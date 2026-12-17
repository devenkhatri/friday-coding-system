import { useCallback, useEffect, useState } from 'react';
import { AudioLines } from 'lucide-react';
import { Button, Field, Input, Select, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import type { DesktopPrefs } from '../../assistant/desktop';
import { DEFAULT_WAKE_PHRASE, wakeNames } from '../../assistant/wakePhrase';
import { DEFAULT_HOTKEY, acceleratorFromEvent, holdToTalkSupported, hotkeyLabel } from '../../assistant/hotkey';

// Only inside the desktop app: the two ways of reaching the assistant without a
// window - a shortcut from anywhere, and a word said out loud - plus whether the
// widget floats over every other app or lives inside Friday's own window. All
// three are preferences of this machine, which is why they sit beside the theme
// and the notification switch rather than on an instance-wide tab.

const legend = 'text-[10.5px] font-semibold text-faint uppercase tracking-wider mb-2';

// Which key names to show: the bridge is always there in the app, but a test or a
// browser tab reaching this file is not a reason to throw.
const platform = (): string => window.friday?.platform ?? '';

export default function VoiceAssistant() {
  const toast = useToast();
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);

  useEffect(() => {
    window.friday
      ?.getPrefs()
      .then(setPrefs)
      .catch(() => {});
    return window.friday?.onPrefs(setPrefs);
  }, []);

  const save = useCallback(
    async (patch: Partial<DesktopPrefs>, note?: string) => {
      try {
        setPrefs(await window.friday!.setPrefs(patch));
        if (note) toast(note);
      } catch (err) {
        toastError(err);
      }
    },
    [toast],
  );

  return (
    <Section
      icon={<AudioLines size={15} className="text-accent" />}
      title="Voice assistant"
      sub="How you reach Friday when its window is not in front of you. The shortcut works from any app, and the wake word is heard on this machine - nothing is sent anywhere to match it."
    >
      {!prefs ? (
        <div className="text-[13px] text-muted">Reading this machine's settings...</div>
      ) : (
        <div className="flex flex-col gap-5">
          <Hotkey prefs={prefs} save={save} />
          <WakeWord prefs={prefs} save={save} />
          <Floating prefs={prefs} save={save} />
        </div>
      )}
    </Section>
  );
}

type Save = (patch: Partial<DesktopPrefs>, note?: string) => Promise<void>;

function Hotkey({ prefs, save }: { prefs: DesktopPrefs; save: Save }) {
  const toast = useToast();
  const [capturing, setCapturing] = useState(false);

  // While capturing, the next combination pressed anywhere on the page is the new
  // shortcut: nothing else gets the key, so Ctrl+W does not close the window on
  // the way to being recorded.
  useEffect(() => {
    if (!capturing) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        setCapturing(false);
        return;
      }
      const accelerator = acceleratorFromEvent(e);
      if (!accelerator) return; // still holding modifiers, or a key Friday will not take
      setCapturing(false);
      void (async () => {
        const free = (await window.friday?.hotkeyAvailable?.(accelerator)) ?? true;
        if (!free) {
          toast(`${hotkeyLabel(accelerator, platform())} is already taken on this machine`, 'error');
          return;
        }
        await save({ hotkey: accelerator }, `Shortcut set to ${hotkeyLabel(accelerator, platform())}`);
      })();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [capturing, save, toast]);

  return (
    <div>
      <div className={legend}>Shortcut</div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant={capturing ? 'primary' : 'default'}
          onClick={() => setCapturing(c => !c)}
          aria-label="Change the talk shortcut"
          className="min-w-52 justify-center font-mono"
        >
          {capturing ? 'Press the keys...' : hotkeyLabel(prefs.hotkey, platform())}
        </Button>
        {capturing ? (
          <span className="text-[12.5px] text-muted">Hold a modifier and a key. Esc to keep the one you have.</span>
        ) : (
          <Button size="sm" onClick={() => void save({ hotkey: DEFAULT_HOTKEY }, 'Shortcut reset')}>
            Reset
          </Button>
        )}
      </div>
      <div className="mt-2.5 max-w-96">
        {/* Holding is only offered where a held shortcut can actually be read as
            held; elsewhere the one thing it can do is said plainly, rather than
            left as a switch that would quietly do nothing. */}
        {holdToTalkSupported(platform()) ? (
          <Field label="What the shortcut does">
            <Select
              value={prefs.pushToTalk ? 'hold' : 'toggle'}
              onChange={e => void save({ pushToTalk: e.target.value === 'hold' }, 'Saved')}
              aria-label="What the shortcut does"
            >
              <option value="hold">Hold to talk, let go to send</option>
              <option value="toggle">Press once to start, again to stop</option>
            </Select>
          </Field>
        ) : (
          <Field
            label="What the shortcut does"
            hint="This system never reports a global shortcut being let go, so the shortcut starts and stops instead of being held down."
          >
            <Select value="toggle" disabled aria-label="What the shortcut does">
              <option value="toggle">Press once to start, again to stop</option>
            </Select>
          </Field>
        )}
      </div>
    </div>
  );
}

function WakeWord({ prefs, save }: { prefs: DesktopPrefs; save: Save }) {
  const [phrase, setPhrase] = useState(prefs.wakeWordPhrase);
  useEffect(() => setPhrase(prefs.wakeWordPhrase), [prefs.wakeWordPhrase]);
  const trimmed = phrase.trim();
  const changed = trimmed !== prefs.wakeWordPhrase && trimmed.length > 0;

  return (
    <div>
      <div className={legend}>Wake word</div>
      <label className="flex items-center gap-2 text-[13px] text-ink cursor-pointer select-none mb-2.5">
        <input
          type="checkbox"
          className="accent-(--accent)"
          checked={prefs.wakeWord}
          onChange={e => void save({ wakeWord: e.target.checked }, 'Saved')}
        />
        Listen for it while Friday is in the tray
      </label>
      <div className="flex flex-wrap items-end gap-2">
        <Field
          label="Phrase"
          hint={`Only the last word has to be heard, so "${DEFAULT_WAKE_PHRASE}" wakes on "${wakeNames(DEFAULT_WAKE_PHRASE).word}" however it was greeted. A longer, less ordinary word is heard more reliably than a short one.`}
        >
          <Input
            value={phrase}
            aria-label="Wake word phrase"
            onChange={e => setPhrase(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && changed) void save({ wakeWordPhrase: trimmed }, 'Wake word saved');
            }}
            placeholder={DEFAULT_WAKE_PHRASE}
            disabled={!prefs.wakeWord}
            className="w-72"
          />
        </Field>
        <Button
          variant="primary"
          disabled={!changed || !prefs.wakeWord}
          onClick={() => void save({ wakeWordPhrase: trimmed }, 'Wake word saved')}
        >
          Save phrase
        </Button>
      </div>
    </div>
  );
}

function Floating({ prefs, save }: { prefs: DesktopPrefs; save: Save }) {
  return (
    <div>
      <div className={legend}>Where the widget lives</div>
      <Select
        value={prefs.overlay ? 'overlay' : 'window'}
        onChange={e => void save({ overlay: e.target.value === 'overlay' }, 'Saved')}
        aria-label="Where the widget lives"
        className="max-w-96"
      >
        <option value="overlay">Floating over every app, bottom right</option>
        <option value="window">Inside Friday's window only</option>
      </Select>
      <div className="mt-2 text-[12.5px] text-muted">
        Floating keeps the assistant on screen with Friday minimised, and {hotkeyLabel(prefs.hotkey, platform())} then
        answers without pulling the workspace to the front.
      </div>
    </div>
  );
}
