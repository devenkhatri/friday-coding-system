import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  api,
  sayStream,
  type AssistantBrainStatus,
  type AssistantTurn,
  type AssistantTurnResult,
  type AssistantUiAction,
} from '../api';
import {
  speechSupported,
  startRecognition,
  speak,
  speakMore,
  endSpeech,
  stopSpeaking,
  synthesisSupported,
  type RecognitionHandle,
} from './speech';
import {
  LocalListener,
  localSpeechSupported,
  listMicrophones,
  getPreferredDevice,
  setPreferredDevice,
  getVoiceModel,
  setVoiceModel,
  setVocabulary,
  setScreenVocabulary,
  type LocalStatus,
  type MicDevice,
} from './localSpeech';
import {
  getTtsEngine,
  getVoice as getTtsVoice,
  loadTts,
  setTtsEngine as storeTtsEngine,
  setVoice as storeTtsVoice,
  ttsSupported,
  type TtsEngine,
} from './tts';
import { collectClickables, clickByLabel } from './clickables';
import { collectScrollables, scrollRegion } from './scrollables';
import { openDraftDialog } from './draftDialog';
import { turnTiming } from './timing';
import type { DesktopPrefs, DesktopScreenshot } from './desktop';
import { AssistantPanel } from './AssistantPanel';
import { applyCommand, snapshotOf } from './overlayBridge';
import { DEFAULT_WAKE_PHRASE, setWakePhrase } from './wakePhrase';
import { tick, ackTick, standbyTone, nearWake, isStopPhrase } from './turns';
import { toastError } from '../ui';
import {
  Conversation,
  initialSnapshot,
  type AskStream,
  type ConversationEffects,
  type ConversationSnapshot,
} from './conversation';
import { AssistantCtx, type AssistantContextValue } from './assistantContext';
import { BrainReadiness, type BrainStatus } from './brainReadiness';
import { ProactiveAnnouncer } from './proactive';
import { useUser } from '../App';
import { useJobs } from './useJobs';
import { useLiveEvent } from '../live';

// The assistant is one conversation that follows you around the app. Opening it
// (floating button, Ctrl+K, the tray, the hotkey, or "Hey Friday" on the desktop)
// starts a session; the mic then stays open until you say you are done, tap it
// off, or stay quiet for a while - there is no button to press between turns.
//
// Two ears, one mouth. In a browser the mic is Chrome's speech recognition; in
// the desktop app (and in browsers without it) it is the offline engine in
// localSpeech.ts, which also listens for the wake word while the panel is closed.
//
// This file is the adapter between that hardware and the turn-taking machine in
// conversation.ts: engine callbacks go in, the machine's snapshot comes out and
// becomes the React context. Everything the machine decides - when a phrase has
// waited long enough, what is an echo, what is queued - lives there, not here.
//
// On the desktop the widget itself is not in this window at all: it is a
// transparent always-on-top window of its own, so it stays on screen with the
// workspace minimised. That window only draws - it reads a copy of this context
// and posts every press back (overlayBridge.ts), so there is still exactly one
// ear, one mouth and one conversation on the machine.

// Whether standby's "heard ..." pill should show everything it hears rather
// than only near misses of the wake word (step 5.3). Off by default, because
// showing every stray sentence Whisper catches is exactly the "being listened
// to" feeling this step is meant to remove.
const DEBUG_HEARD_KEY = 'friday.voice.debugHeard';
function getDebugHeard(): boolean {
  try {
    return localStorage.getItem(DEBUG_HEARD_KEY) === '1';
  } catch {
    return false;
  }
}

// Step 6.3: a deferred click is aimed at the page a navigate in the same turn
// is about to open, not at a menu one click away, so it is given longer than
// clickByLabel's ordinary wait before it is told the same thing a stray label
// would be - that nothing by that name is there.
const DEFERRED_CLICK_WAIT_MS = 3000;

export function AssistantProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams();
  const [search] = useSearchParams();
  const qc = useQueryClient();
  const desktop = !!window.friday?.desktop;
  // Chrome's recognizer does not work inside Electron; the offline engine does.
  const useLocalEngine = desktop || !speechSupported();

  const [mode, setModeState] = useState<'voice' | 'chat'>('voice');
  // Read by showWorkspace, which runs from a timer long after the render that set it.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [snap, setSnap] = useState<ConversationSnapshot>(initialSnapshot);
  const [engineStatus, setEngineStatus] = useState('');
  const [engineError, setEngineError] = useState(false);
  const [brainStatus, setBrainStatus] = useState<BrainStatus>('unknown');
  const [wakeActive, setWakeActive] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [heard, setHeard] = useState('');
  const heardTimer = useRef<number | null>(null);
  const [speechProb, setSpeechProb] = useState(0);
  const [devices, setDevices] = useState<MicDevice[]>([]);
  const [deviceId, setDeviceId] = useState(getPreferredDevice());
  const [voiceModel, setVoiceModelState] = useState(getVoiceModel());
  const [ttsEngine, setTtsEngineState] = useState<TtsEngine>(getTtsEngine);
  const [ttsVoice, setTtsVoiceState] = useState(getTtsVoice);
  const [ttsStatus, setTtsStatus] = useState('');
  const [prefs, setPrefsState] = useState<DesktopPrefs | null>(null);
  const [debugHeard, setDebugHeardState] = useState(getDebugHeard);
  // Whether the /assistant page is the surface right now (see enterFullScreen
  // below). The ref is what the window-level Escape handler reads, since it is
  // registered once and would otherwise be frozen at false.
  const [fullScreen, setFullScreenState] = useState(false);
  const fullScreenRef = useRef(false);
  // onHeard below is captured once, inside a LocalListener created at most
  // once (see ensureLocal) - so it reads the checkbox through this ref rather
  // than the state above, which would otherwise be frozen at whatever it was
  // the moment the listener was built.
  const debugHeardRef = useRef(debugHeard);

  const rec = useRef<RecognitionHandle | null>(null);
  const local = useRef<LocalListener | null>(null);

  // Step 6.1's other half: the server's warm CLI process is what actually takes
  // 10 to 15 s cold, and nothing used to say so. This polls the status route
  // (see brainReadiness.ts) until it is ready; every place below that already
  // sends a prewarm calls start() right after, so the poll and the nudge stay
  // in lockstep with each other.
  const brainReady = useRef<BrainReadiness | null>(null);
  if (!brainReady.current) {
    brainReady.current = new BrainReadiness({
      fetchStatus: () => api.get<AssistantBrainStatus>('/api/assistant/status?prewarm=1'),
      onChange: setBrainStatus,
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: id => window.clearTimeout(id),
    });
  }

  // The machine is created once and never replaced, so timers and the queue
  // survive every render. It reaches the outside world through this ref, which
  // is refreshed below with the current render's closures; the clock and the
  // timers are the browser's and never change, so they are wired in directly.
  const effects = useRef<Omit<ConversationEffects, 'now' | 'setTimeout' | 'clearTimeout'> | null>(null);
  const conversation = useRef<Conversation | null>(null);
  if (!conversation.current) {
    conversation.current = new Conversation(
      {
        ask: (text, stream) => effects.current!.ask(text, stream),
        speak: (text, opts) => effects.current!.speak(text, opts),
        speakMore: text => effects.current!.speakMore(text),
        endSpeech: () => effects.current!.endSpeech(),
        stopSpeaking: () => effects.current!.stopSpeaking(),
        setSpeaking: on => effects.current!.setSpeaking(on),
        startMic: () => effects.current!.startMic(),
        stopMic: () => effects.current!.stopMic(),
        showPanel: () => effects.current!.showPanel(),
        tick: () => effects.current!.tick(),
        ack: () => effects.current!.ack(),
        standbyTone: () => effects.current!.standbyTone(),
        endSession: () => effects.current!.endSession(),
        applyUi: r => effects.current!.applyUi(r),
        confirmWake: () => effects.current!.confirmWake(),
        now: () => Date.now(),
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: id => window.clearTimeout(id),
      },
      setSnap,
    );
    // Set the engine type: 'local' for desktop and browsers without Web Speech,
    // 'webspeech' for Chrome/Edge/etc.
    conversation.current.engine = useLocalEngine ? 'local' : 'webspeech';
  }
  const conv = conversation.current;

  // Step 6.2: the three things Friday says without being asked. Which live
  // events are worth a line is decided in proactive.ts, and whether there is
  // anybody there to hear it is decided by Conversation.announce; this only
  // wires the two together and holds them back while a turn is in progress.
  const user = useUser();
  const announcer = useRef<ProactiveAnnouncer | null>(null);
  if (!announcer.current) {
    announcer.current = new ProactiveAnnouncer({
      busy: () => conv.snapshot.state === 'thinking' || conv.snapshot.state === 'speaking',
      say: text => conv.announce(text),
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: id => window.clearTimeout(id),
    });
  }
  const proactive = announcer.current;

  // Where the person is, so "this task" and "here" mean something to the brain.
  const context = useRef({
    path: '/',
    project_id: null as number | null,
    task_id: null as number | null,
    whiteboard_id: null as number | null,
  });
  useEffect(() => {
    const pid = (location.pathname.match(/^\/projects\/(\d+)/) ?? [])[1];
    // ?session= is the Plan page's open whiteboard - and also Chat's open thread,
    // so only the Plan page reports one.
    const onPlan = /^\/projects\/\d+\/plan$/.test(location.pathname);
    context.current = {
      path: location.pathname,
      project_id: pid ? Number(pid) : null,
      task_id: search.get('task') ? Number(search.get('task')) : null,
      whiteboard_id: onPlan && search.get('session') ? Number(search.get('session')) : null,
    };
  }, [location.pathname, search, params]);

  // The operator's jobs (docs/cognitive-architecture-plan.md, "Jobs and their
  // events"): seeded from a detail fetch, then kept current by job_event
  // messages. At most one is running or waiting at a time.
  const { jobs, activeJob, confirmJob, denyJob, stopJob, sayToJob, acceptSkill, rejectSkill, seedJob } = useJobs();

  // The stop (docs/cognitive-architecture-plan.md): the hotkey, the tray and a
  // spoken "stop" all end here; a spoken stop only counts while a job is active.
  const jobRunningRef = useRef(false);
  jobRunningRef.current = activeJob !== null;
  useEffect(() => {
    conv.setJobActive(activeJob !== null);
  }, [conv, activeJob]);
  const stopHands = useCallback(async () => {
    try {
      await api.post('/api/computer/stop', { reason: 'spoken or pressed' });
    } catch (err) {
      toastError(err);
    }
  }, []);
  const onFinalText = useCallback(
    (t: string) => {
      if (jobRunningRef.current && isStopPhrase(t)) {
        void stopHands();
        return;
      }
      conv.onFinal(t);
    },
    [conv, stopHands],
  );

  // "Hey Friday, move the login task to ready": show the window, open in voice
  // mode, and let the machine treat whatever followed the wake word as the first
  // thing said. The one LocalListener is created once, so it reaches this by ref.
  // Set below, once prefs are known: whether the widget is its own window.
  const overlayRef = useRef(false);
  const showPanel = useCallback(() => {
    // With the overlay on, the widget is already in front of everything, so the
    // wake word must not drag the whole workspace up with it - that is the point
    // of the overlay. Without it, the panel is inside the window, so show it.
    if (!overlayRef.current) window.friday?.show().catch(() => {});
    setModeState('voice');
  }, []);

  // Being asked a question must not disturb what the person was doing, but acting
  // on the app itself is the opposite: a page opened, a button pressed or a column
  // scrolled behind a window they cannot see is work done in secret. Friday would
  // say "opened it" over a screen that never changed - and a click aimed at a page
  // the person cannot see can even come back as "I could not find it on this
  // screen", because the window that holds it is not the one in front of them. So
  // whenever Friday is about to touch the workspace, the workspace comes forward.
  // This is the one thing the overlay deliberately does not do on its own.
  const showWorkspace = useCallback(() => {
    void window.friday
      ?.show()
      .then(() => {
        // Raising the workspace takes the keyboard with it, so a conversation being
        // typed into the overlay gets it straight back - otherwise the next line
        // would land in the window Friday had just brought forward.
        if (overlayRef.current && conv.snapshot.open && modeRef.current === 'chat') {
          window.friday?.setOverlayFocused?.(true);
        }
      })
      .catch(() => {});
  }, [conv]);
  const onWake = useCallback(
    (rest: string) => {
      showPanel();
      conv.onWake(rest);
    },
    [conv, showPanel],
  );
  const ensureLocal = useCallback((): LocalListener => {
    if (!local.current) {
      local.current = new LocalListener({
        onInterim: t => conv.onInterim(t),
        onFinal: onFinalText,
        onWake: r => onWake(r),
        onError: e => conv.onMicError(e),
        onEnd: () => {},
        onStatus: (s: LocalStatus) => {
          setEngineStatus(s.phase === 'ready' ? '' : s.detail);
          setEngineError(s.phase === 'error');
        },
        onMode: m => {
          setWakeActive(m === 'wake');
          conv.setWakeActive(m === 'wake');
          if (m !== 'off')
            listMicrophones()
              .then(setDevices)
              .catch(() => {});
        },
        onLevel: (level, speech) => {
          setMicLevel(level);
          setSpeechProb(speech);
        },
        // Step 5.3: standby's pill is for near misses - something close enough
        // to the wake word that it explains why the ear twitched - not a replay
        // of everything said in the room. An actual wake hit and the debug
        // checkbox both bypass the filter.
        onHeard: (text, wake) => {
          if (!wake && !nearWake(text) && !debugHeardRef.current) return;
          setHeard(wake ? `heard "${text}"` : `heard "${text}" (not the wake word)`);
          if (heardTimer.current) window.clearTimeout(heardTimer.current);
          heardTimer.current = window.setTimeout(() => setHeard(''), 4000);
        },
      });
    }
    return local.current;
  }, [conv, onWake, onFinalText]);

  // Load the resumable conversation when the panel opens, and warm up the brain.
  useEffect(() => {
    if (!snap.open) return;
    api
      .get<{ turns: AssistantTurn[] }>('/api/assistant/session')
      .then(h => conv.loadHistory(h.turns))
      .catch(() => {});
    api.post('/api/assistant/prewarm').catch(() => {});
    // Reopening the panel is also when the server's 30-minute idle reaper is
    // most likely to have caught the brain napping since the last turn, so
    // this is the moment a stale "ready" would be most misleading.
    brainReady.current?.start();
  }, [snap.open, conv]);

  // A turn that failed is not proof the brain is cold, but it is the moment a
  // long-hanging first request would have just looked like nothing happening,
  // so it is also the moment worth checking again.
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (snap.error && !lastErrorRef.current) brainReady.current?.start();
    lastErrorRef.current = snap.error;
  }, [snap.error]);

  // The live stream of everything happening in the app (live.ts). Almost all of
  // it is somebody else's news; the announcer keeps the two or three lines that
  // are this person's.
  useLiveEvent('draft_event', m => proactive.onEvent(m));
  useLiveEvent('run_event', m => proactive.onEvent(m));
  useLiveEvent('job_event', m => proactive.onEvent(m));

  // Who is listening, so a run somebody else started is never announced here.
  useEffect(() => {
    proactive.setUser(user?.id ?? null);
  }, [proactive, user?.id]);

  // A line that arrived while Friday was thinking or talking waits for the turn
  // to be over; this is what tells it the turn is over.
  useEffect(() => {
    proactive.pump();
  }, [proactive, snap.state]);

  // Friday's own voice is about 90 MB of weights, so it is fetched the first
  // time it is about to be needed - the panel open in voice mode on the desktop,
  // or the ear on anywhere (the full-screen page is typed mode with a
  // microphone) - rather than at app start. Until it is here `speak()` uses the
  // system voice, so nothing waits on this.
  useEffect(() => {
    if (!desktop || !snap.open || (mode !== 'voice' && !snap.voice)) return;
    if (ttsEngine !== 'neural' || !ttsSupported()) return;
    loadTts(s => setTtsStatus(s.phase === 'ready' ? '' : s.detail)).catch(() => {});
  }, [desktop, snap.open, snap.voice, mode, ttsEngine]);

  // On the desktop the assistant is always a wake word away: warm it up once the app has settled.
  useEffect(() => {
    if (!desktop) return;
    const t = window.setTimeout(() => {
      api.post('/api/assistant/prewarm').catch(() => {});
      brainReady.current?.start();
    }, 4000);
    return () => window.clearTimeout(t);
  }, [desktop]);

  // Reached only through the effects ref below, so these need no stable identity.
  const applyUi = (r: AssistantTurnResult) => {
    // What has to touch the screen itself, in the order it was given.
    const moves: AssistantUiAction[] = [];
    // Anything here changes what the app is showing, so the app has to be the thing
    // the person is looking at. Decided before any of it runs, so the window is
    // already up while React routes and while a click waits for its element -
    // raising it afterwards would mean pressing things on a screen nobody saw.
    const touchesTheApp = r.ui.some(
      u =>
        ((u.type === 'navigate' || u.type === 'open_task') && !!u.path) ||
        (u.type === 'click' && !!u.label) ||
        u.type === 'scroll' ||
        u.type === 'close_draft' ||
        u.type === 'confirm_draft',
    );
    if (touchesTheApp) showWorkspace();
    for (const u of r.ui) {
      if ((u.type === 'navigate' || u.type === 'open_task') && u.path) navigate(u.path);
      else if ((u.type === 'click' && u.label) || u.type === 'scroll') moves.push(u);
      // A ticket still being drafted is thrown away or filed by the dialog holding
      // it, so the same press the person would make is the one that happens.
      else if (u.type === 'close_draft') openDraftDialog()?.close();
      else if (u.type === 'confirm_draft') openDraftDialog()?.create();
    }
    if (r.actions.some(a => a.ok)) void qc.invalidateQueries();
    // These run after the navigation above and in the order they were given, so
    // "open the menu, then that item" and "go to the board and scroll down" both
    // work: each one waits for its element to appear.
    if (moves.length)
      void (async () => {
        for (const m of moves) {
          const done =
            m.type === 'click'
              ? await clickByLabel(m.label!, m.deferred ? DEFERRED_CLICK_WAIT_MS : undefined)
              : await scrollRegion({ target: m.label, direction: m.direction ?? 'down', amount: m.amount });
          if (!done) {
            conv.reportError(
              m.type === 'click'
                ? `I could not find "${m.label}" on this screen.`
                : `I could not find ${m.label ? `"${m.label}"` : 'anything'} to scroll on this screen.`,
            );
            break;
          }
        }
      })();
  };

  // One turn, and a second one only when Friday asked to look at the screen:
  // the screenshot can only be taken here, so the same thing is said again with
  // it attached. Read-only - Friday sees the screen, it never touches it.
  const ask = async (text: string, stream?: AskStream): Promise<AssistantTurnResult> => {
    const canSee = () => !!window.friday?.captureScreen;
    // What is on screen right now goes with the turn, so Friday can press
    // anything the person can see, not only what has an action of its own, and
    // move the parts of it that scroll.
    // A ticket open in the New Task dialog goes with it too: it is not on the board
    // yet, so nothing else on the server knows the person is looking at it.
    const body = (screen: DesktopScreenshot | null, seeing: boolean) => {
      // Step 3.6: the ears should get "Retry" and "Plan" right the same way
      // they get a project's names right, and only the page knows what is on
      // screen right now.
      setScreenVocabulary(collectClickables());
      const dialog = openDraftDialog();
      return {
        text,
        context: {
          ...context.current,
          can_see_screen: seeing,
          clickables: collectClickables(),
          scrollables: collectScrollables(),
          draft: dialog ? { id: dialog.draftId } : null,
        },
        screen,
      };
    };
    turnTiming.mark('sent');
    // The first pass is streamed when anyone is listening for it (step 4.2), so
    // Friday starts speaking at the first sentence. The screenshot pass never
    // is: by then the person has already heard nothing at all for a pass, and
    // the plain route is what that second, cold call answers on.
    const first = stream
      ? await sayStream(body(null, canSee()), stream)
      : await api.post<AssistantTurnResult>('/api/assistant/say', body(null, canSee()));
    if (!first.needs_screen) return first;
    const shot = canSee() ? await window.friday!.captureScreen!().catch(() => null) : null;
    // A refused or failed capture is honest: Friday is told it cannot see.
    return api.post<AssistantTurnResult>('/api/assistant/say', body(shot, !!shot));
  };

  // Starting the ears is the one effect that can fail in three ways, so the
  // machine is told which: running, never started, or dropped on the way up.
  const startMic = () => {
    if (rec.current) return;
    if (useLocalEngine) {
      if (!localSpeechSupported()) {
        conv.micUnavailable('This browser cannot listen. Type instead.');
        return;
      }
      const l = ensureLocal();
      rec.current = l.asHandle();
      conv.micStarted();
      l.setMode('talk').catch(() => {
        rec.current = null;
        conv.micStopped();
      });
      return;
    }
    const handle = startRecognition({
      onInterim: t => conv.onInterim(t),
      onFinal: onFinalText,
      onError: e => conv.onMicError(e),
      onEnd: () => {},
    });
    if (!handle) {
      conv.micUnavailable('This browser cannot listen. Type instead, or use Chrome.');
      return;
    }
    rec.current = handle;
    conv.micStarted();
  };

  const stopMic = () => {
    rec.current?.stop();
    rec.current = null;
    // When the conversation mic goes quiet on the desktop, fall back to wake mode
    // rather than off, so "Hey Friday" keeps working.
    const rest = desktop && prefs?.wakeWord ? 'wake' : 'off';
    if (useLocalEngine && local.current) local.current.setMode(rest).catch(() => {});
  };

  // The half-duplex safety net (step 2.2) only means anything for the offline
  // engine's own voice detector; Chrome's Web Speech behaves differently and
  // has no such option, so there is nothing to forward there.
  const setSpeaking = (on: boolean) => {
    local.current?.setSpeaking(on);
  };

  // Refreshed on every render so a timer that fires minutes from now still calls
  // this render's navigate, query client and desktop preferences.
  effects.current = {
    ask,
    speak,
    speakMore,
    endSpeech,
    stopSpeaking,
    setSpeaking,
    startMic,
    stopMic,
    showPanel,
    tick,
    ack: () => ackTick(),
    standbyTone,
    endSession: () => void api.post('/api/assistant/end').catch(() => {}),
    applyUi: r => {
      // What this conversation asked for is what it may announce later (step
      // 6.2): the drafts it started finishing, the runs it started ending.
      proactive.noteActions(r.actions);
      for (const act of r.actions) if (act.job_id) seedJob(act.job_id, { report: true });
      applyUi(r);
    },
    // Step 5.2: only the offline engine has a wake word to confirm; on Web
    // Speech (or before the first LocalListener exists) this is a no-op.
    confirmWake: () => local.current?.confirmPendingWakeSpelling(),
  };
  conv.synthesisAvailable = synthesisSupported();

  const openPanel = useCallback(
    (opts: { voice?: boolean } = {}) => {
      setModeState(opts.voice ? 'voice' : 'chat');
      conv.open({ voice: opts.voice });
    },
    [conv],
  );

  // Switching to chat stops the mic; switching to voice starts it.
  const setMode = useCallback(
    (m: 'voice' | 'chat') => {
      setModeState(m);
      conv.setVoice(m === 'voice');
    },
    [conv],
  );

  // The /assistant page taking the conversation over. It opens the same session
  // the corner panel would - that is what loads the history, warms the brain and
  // gives the status line something to say - in typed mode, because the page is
  // the typed surface at full size; its microphone button turns the ear on
  // without ever becoming the HUD.
  const enterFullScreen = useCallback(() => {
    fullScreenRef.current = true;
    setFullScreenState(true);
    setModeState('chat');
    if (!conv.snapshot.open) conv.open();
  }, [conv]);

  // Leaving the page hands the conversation back to the corner, still running.
  // Closing it here would cut Friday off mid-sentence every time it navigated
  // somewhere on its own, which is half of what it is asked to do.
  const exitFullScreen = useCallback(() => {
    fullScreenRef.current = false;
    setFullScreenState(false);
  }, []);

  // The panel's own way of opening a page: a chip under an answer ("Created #31").
  // Pressed in the overlay it is a press in a window with no routes in it, so the
  // workspace is what moves - and it has to be in front to be worth moving.
  const goTo = useCallback(
    (path: string) => {
      showWorkspace();
      navigate(path);
    },
    [navigate, showWorkspace],
  );

  const closePanel = useCallback(() => conv.close(), [conv]);
  const toggleVoice = useCallback(() => conv.toggleVoice(), [conv]);
  // "That's all": the session is gone, and with it every promise it made.
  const endConversation = useCallback(() => {
    proactive.reset();
    conv.endConversation();
  }, [conv, proactive]);
  const send = useCallback((text: string) => conv.send(text), [conv]);

  // The shortcut pressed twice rather than held ("Press once to start, again to
  // stop", and the only mode macOS can offer). The shell cannot tell the two
  // presses apart - it has no idea whether the microphone is live - so it asks
  // for a toggle and this decides: start a conversation, or end the sentence
  // being spoken into the one already open, which sends it and closes the ear.
  const toggleTalk = useCallback(() => {
    if (conv.snapshot.voice) conv.endUtterance();
    else openPanel({ voice: true });
  }, [conv, openPanel]);

  // Desktop: preferences, the tray/hotkey signals, and the wake word.
  useEffect(() => {
    if (!desktop) return;
    window
      .friday!.getPrefs()
      .then(setPrefsState)
      .catch(() => {});
    const offPrefs = window.friday!.onPrefs(setPrefsState);
    const offAssistant = window.friday!.onAssistant(msg => {
      if (msg.action === 'listen') openPanel({ voice: true });
      if (msg.action === 'toggle') toggleTalk();
      // Push to talk: the hotkey came up, so the sentence spoken into it is over.
      if (msg.action === 'release') conv.endUtterance();
      if (msg.action === 'stop') void stopHands();
    });
    return () => {
      offPrefs();
      offAssistant();
    };
  }, [conv, desktop, openPanel, stopHands, toggleTalk]);

  // The wake word is a preference too. The matcher is module-level (wakePhrase.ts)
  // because the engine, the turn-taking machine and standby's pill all have to
  // agree on it, so this is the one place that tells it what the phrase is.
  useEffect(() => {
    setWakePhrase(prefs?.wakeWordPhrase || DEFAULT_WAKE_PHRASE);
  }, [prefs?.wakeWordPhrase]);

  useEffect(() => {
    if (!desktop || !prefs) return;
    if (prefs.wakeWord && localSpeechSupported()) {
      const l = ensureLocal();
      if (!conv.snapshot.voice) l.setMode('wake').catch(() => {});
      // Step 6.1: for as long as the wake word is armed, the desktop is a
      // "Hey Friday" away at any moment, so the warm process should be too -
      // not merely warm for the 30 minutes after the last turn. The panel-open
      // effect above still fires its own plain prewarm on top of this; that is
      // fine; a plain prewarm never touches the keep-warm flag this sets (see
      // warmClaude.ts's prewarm()), it only starts the process if it is not
      // already up.
      api.post('/api/assistant/prewarm', { keep: true }).catch(() => {});
      brainReady.current?.start();
    } else {
      if (local.current && !conv.snapshot.voice) {
        local.current.setMode('off').catch(() => {});
      }
      // The wake word just went off (or was never on): hand the warm process
      // back to the ordinary 30-minute idle rule.
      api.post('/api/assistant/prewarm', { keep: false }).catch(() => {});
      brainReady.current?.start();
    }
    // Step 5.4: only the wake-word flag itself should rearm this effect - any
    // other change to `prefs` (the model, the microphone) used to call
    // setMode('wake') again on a mode already in effect, which paused and
    // restarted the microphone for no reason every time a preference changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv, desktop, prefs?.wakeWord, ensureLocal]);

  // A different microphone or a different model means a new engine, brought back
  // up in the mode the old one was in so the conversation does not notice.
  const restartEngine = useCallback(() => {
    const l = local.current;
    if (!l) return;
    const m = l.currentMode;
    l.destroy()
      .then(() => {
        local.current = null;
        if (m !== 'off')
          ensureLocal()
            .setMode(m)
            .catch(() => {});
      })
      .catch(() => {});
  }, [ensureLocal]);

  const setDevice = useCallback(
    (id: string) => {
      setPreferredDevice(id);
      setDeviceId(id);
      restartEngine();
    },
    [restartEngine],
  );

  useEffect(() => {
    listMicrophones()
      .then(setDevices)
      .catch(() => {});
  }, []);

  // The names the ears should get right change with the project you are in.
  const vocabProject = context.current.project_id;
  const vocabPathProjectId = /^\/projects\/(\d+)/.exec(location.pathname)?.[1];
  useEffect(() => {
    if (!useLocalEngine) return;
    const pid = vocabPathProjectId;
    api
      .get<{ words: string[] }>(`/api/assistant/vocabulary${pid ? `?project_id=${pid}` : ''}`)
      .then(r => setVocabulary(r.words))
      .catch(() => {});
  }, [useLocalEngine, vocabPathProjectId, vocabProject]);

  // A new model also means a new download before it can listen again.
  const setModel = useCallback(
    (id: string) => {
      setVoiceModel(id);
      setVoiceModelState(id);
      restartEngine();
    },
    [restartEngine],
  );

  // The mouth is a preference, not a download that has to be redone: Kokoro
  // takes the voice per sentence, so switching either one only changes what the
  // next thing Friday says sounds like.
  const setTtsEngine = useCallback((engine: TtsEngine) => {
    storeTtsEngine(engine);
    setTtsEngineState(engine);
  }, []);

  const setTtsVoice = useCallback((id: string) => {
    storeTtsVoice(id);
    setTtsVoiceState(id);
  }, []);

  const setPrefs = useCallback((patch: Partial<DesktopPrefs>) => {
    window.friday
      ?.setPrefs(patch)
      .then(setPrefsState)
      .catch(() => {});
  }, []);

  const setDebugHeard = useCallback((v: boolean) => {
    try {
      localStorage.setItem(DEBUG_HEARD_KEY, v ? '1' : '0');
    } catch {
      /* no storage is fine; the checkbox just will not remember itself */
    }
    debugHeardRef.current = v;
    setDebugHeardState(v);
  }, []);

  // Ctrl+K / Cmd+K opens for typing; Escape closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openPanel();
        // The full-screen page has nothing in a corner to dismiss, so Escape
        // there belongs to whatever the person is actually typing into.
      } else if (e.key === 'Escape' && conv.snapshot.open && !fullScreenRef.current) closePanel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [conv, openPanel, closePanel]);

  useEffect(
    () => () => {
      rec.current?.stop();
      conv.dispose();
      proactive.dispose();
      stopSpeaking();
      brainReady.current?.stop();
      void local.current?.destroy();
    },
    [conv, proactive],
  );

  const value = useMemo<AssistantContextValue>(
    () => ({
      ...snap,
      // One pill, two engines. The ear's news comes first: not being heard
      // matters more than not yet being spoken to in the better voice.
      engineStatus: engineStatus || ttsStatus,
      engineError,
      brainStatus,
      wakeActive,
      heard,
      debugHeard,
      setDebugHeard,
      micLevel,
      speechProb,
      usesLocalEngine: useLocalEngine,
      devices,
      deviceId,
      setDevice,
      voiceModel,
      setModel,
      ttsEngine,
      setTtsEngine,
      ttsVoice,
      setTtsVoice,
      speechAvailable: useLocalEngine ? localSpeechSupported() : speechSupported(),
      desktop,
      prefs,
      setPrefs,
      mode,
      setMode,
      openPanel,
      closePanel,
      fullScreen,
      enterFullScreen,
      exitFullScreen,
      toggleVoice,
      send,
      endConversation,
      navigate: goTo,
      jobs,
      activeJob,
      confirmJob,
      denyJob,
      stopJob,
      sayToJob,
      acceptSkill,
      rejectSkill,
    }),
    [
      snap,
      engineStatus,
      ttsStatus,
      engineError,
      brainStatus,
      wakeActive,
      heard,
      debugHeard,
      setDebugHeard,
      micLevel,
      speechProb,
      devices,
      deviceId,
      setDevice,
      voiceModel,
      setModel,
      ttsEngine,
      setTtsEngine,
      ttsVoice,
      setTtsVoice,
      mode,
      setMode,
      useLocalEngine,
      desktop,
      prefs,
      setPrefs,
      openPanel,
      closePanel,
      fullScreen,
      enterFullScreen,
      exitFullScreen,
      toggleVoice,
      send,
      endConversation,
      goTo,
      jobs,
      activeJob,
      confirmJob,
      denyJob,
      stopJob,
      sayToJob,
      acceptSkill,
      rejectSkill,
    ],
  );

  // The floating overlay (overlayBridge.ts). This window keeps the ear, the mouth
  // and the conversation; the overlay window gets a copy of what to draw after
  // every change. A shell too old to have the relay keeps the in-app orb, as does
  // anyone who turned the overlay off in the tray.
  const overlayOn = desktop && prefs?.overlay !== false && !!window.friday?.publishOverlayState;
  overlayRef.current = overlayOn;
  useEffect(() => {
    if (!overlayOn) return;
    window.friday?.publishOverlayState?.(snapshotOf(value));
  }, [overlayOn, value]);

  // Presses come back the other way. The handler reads the context through a ref
  // so a press in the overlay always reaches the current render's functions,
  // rather than resubscribing on every turn.
  const valueRef = useRef(value);
  valueRef.current = value;
  useEffect(() => {
    if (!desktop) return;
    return window.friday?.onOverlayCommand?.(cmd => applyCommand(valueRef.current, cmd));
  }, [desktop]);

  // Every channel the shell may have held something on is now subscribed, so it can
  // let go: a press in the floating widget, or the hotkey that rebuilt this window
  // after it was closed for real. A message on a channel nothing has subscribed to
  // yet is dropped without a sound, which is why this is a signal rather than the
  // shell simply waiting for the page to load - and why it must stay the last of
  // these effects, after onAssistant and onOverlayCommand above.
  useEffect(() => {
    if (desktop) window.friday?.ready?.();
  }, [desktop]);

  return (
    <AssistantCtx.Provider value={value}>
      {children}
      {/* Only ever one widget on screen: in the overlay window, or in this one. */}
      {!overlayOn && <AssistantPanel />}
    </AssistantCtx.Provider>
  );
}
