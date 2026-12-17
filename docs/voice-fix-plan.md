# Friday voice assistant: findings and fix plan

An assessment of why talking to Friday does not feel like a conversation, as of 2026-09-05, and an ordered plan to fix it.
The design of the assistant is in `assistant-plan.md`; this document is about the gap between that design and what happens on the machine.
Each step below is one pull request that lands green on its own.

## How this was assessed

Three sources, read together.

- The code: `packages/web/src/assistant/*` (ears, mouth, turn-taking), `packages/server/src/services/assistant.ts` and `warmClaude.ts` (brain), `packages/desktop/src/main.ts` (shell).
- The live database: 591 assistant turns across 13 sessions in `data/friday.db`, 2026-08-28 to 2026-09-04.
- The desktop log: `%APPDATA%\@friday\desktop\logs\app.log`, 3,418 lines, which carries every transcript the offline engine produced with its audio length and transcription time.

The transcripts and turns are quoted below as they were recorded.

## What "seamless" has to mean

- You say something once, and it is heard once, whole, and only your words are heard.
- The reply starts within about a second and a half of you finishing.
- Friday never answers itself.
- "Hey Friday" works the first time, and the app shows plainly whether it is in a conversation, on standby, or off.
- The UI never freezes while Friday is listening.

| Measure | Today | Target |
|---|---|---|
| Person's turns that were actually Friday's own voice (last long conversation, 2026-08-29) | 16 of 35 | 0 |
| End of speech to request sent (offline engine) | 1.8 to 2.5 s typical, up to 7 s | under 0.9 s |
| Request sent to first spoken word, warm | 1.6 to 3 s | under 1.5 s |
| Request sent to first spoken word, cold or with a screenshot | 6 to 14 s | under 4 s |
| Renderer crashes in the log | 3 | 0 |
| Wake-word standby shown as | a muted-mic icon | its own state |

## Findings

### A. Friday hears itself, and talks to itself

This is the biggest problem and it explains most of what feels wrong.

The microphone stays open while Friday speaks, by design, so you can interrupt.
Friday's voice comes back through the microphone, the voice detector treats it as speech, Whisper transcribes it, and the words are sent to the brain as if you had said them.
The brain answers, that answer is echoed back, and the conversation runs on its own.
The 2026-08-29 session shows the loop plainly:

```
07:54:07 Friday: "Will do."
07:54:11 Friday: "Sounds good."
07:54:11 you:    "Will do."            <- Friday's own line, 4 s later
07:54:13 Friday: "Sounds good."
08:01:02 Friday: "Anything else?"
08:01:05 you:    "Anything else?"      <- echo
08:01:07 Friday: "Draft 36 finished writing - it's ready in Plan. Want me to confirm it?"
08:01:14 you:    "36 finished writing." <- echo
```

Twelve more turns in that session are echoes, and several are echo and person merged into one utterance, which the brain then misreads:

```
"Yes, that's right. Anything else? Open my Friday Task Board. Opening the front."
"I'll let you know once it's done. the draft out of two is ready ... move it to back lock"
```

Why the existing guard does not catch it.
`looksLikeEcho` in `AssistantProvider.tsx` compares a transcript only with the sentence Friday is saying *right now* (`sayingRef`).
That ref is cleared the moment speech synthesis reports the end of the utterance.
But the offline engine delivers the transcript later: the detector waits 1.1 s of silence before closing the segment, then Whisper runs (0.3 to 6 s in the log), then the 650 ms pause timer fires.
By the time the echo arrives, `sayingRef` is empty, or already holds the next sentence, and the check passes it through.
When you and the echo overlap in one segment, the word-overlap ratio drops under 0.6 and the mixed text goes through too.
`lastSaidRef` exists but is never used for echo.

Why hardware echo cancellation does not help.
The mic is opened with `echoCancellation: true`, but Chromium's canceller only knows about audio Chromium itself plays.
Friday speaks through `speechSynthesis`, which on Windows is the system voice playing outside Chromium's audio path, so the canceller has nothing to subtract.
Playing Friday's voice through a Web Audio node would give the canceller its reference and remove most of the echo at the source (see step 4.1).

### B. Every turn is slow, and the slowness stacks

The time from your last word to Friday's first word is a sum of waits, none of which is bad alone.

| Stage | Where | Time |
|---|---|---|
| Detector waits for silence before closing the utterance | `localSpeech.ts` `END_SLOW_MS` | 1.1 s (0.45 s when the phrase reads complete) |
| Whisper transcribes the utterance | log | 0.25 to 0.7 s on WebGPU; 2 to 6 s when a partial pass is in the way |
| Pause timer before sending | `AssistantProvider.tsx` `PAUSE_MS` | 0.65 s (0.2 s when complete) |
| Brain, warm process, sonnet | database | 1.6 to 3 s |
| Brain, cold start or with a screenshot | database | 7.7 s for a query, 14.4 s for a screen look |
| Speech synthesis begins | Windows voice | ~0.3 s |

The pause timer exists for Chrome's Web Speech, which delivers a sentence in pieces.
The offline engine already delivered a whole utterance, so the 650 ms is paid for nothing.

The brain's warm process is killed after 30 minutes idle (`warmClaude.ts` `IDLE_MS`), and the desktop prewarm runs once at startup.
So the first request after any real break pays a cold CLI start with the full first prompt, which is the 6 to 10 s "Friday is thinking" that makes the wake word feel broken.

Nothing is streamed.
The spoken sentence is only known when the whole reply, actions and marker included, has arrived.

### C. Listening is fragile

- Whisper and the voice detector's post-processing run on the main thread.
  `localSpeech.ts` imports `@huggingface/transformers` and calls the pipeline directly.
  Every transcription freezes the page, including the orb animation and the HUD, for its whole duration.
  The log shows three `renderer gone crashed` events, one right after `whisper small ready on webgpu` with an uncaught `TypeError`.
- One serial queue carries both the live partial passes and the final pass.
  `partial()` re-transcribes the entire growing segment every 900 ms, so a 12 s utterance costs thirteen passes of increasing length, and the final has to wait behind whichever partial is running.
  The 2 to 6 s transcription times in the log are this.
- An utterance has no maximum length.
  A noisy room or a TV keeps the detector open; the log has 12.4 s and 12.9 s wake-mode segments.
  Long segments are where Whisper loops, which is what produced this in talk mode on 2026-09-04 and sent it to the brain as a request:

```
"Friday, Friday, Friday, Friday, Friday, ... (70 times) ... Hey Friday! Here Friday. I am going to improve it."
```

  You said "Hey Friday" four times in two seconds because nothing was happening; the queue was busy with the loop.
- The hallucination filter misses the repetition case and the bracketed placeholders only partly: `(speaking in foreign language)`, `[NON-ENGLISH SPEECH]` and `(laughs)` are caught, but a repeated word is not.
- The multilingual model is loaded without a language, so transformers.js logs `No language specified - defaulting to English` on every pass.
  That line is 1,885 of the 3,418 lines in the log, and it is recorded at error level, which hides the real errors.
- Switching the microphone off and on again re-acquires the stream through the library's own `getUserMedia`, not the app's `micStream()`, so a chosen microphone falls back to the system default.
  Latent today, because with the wake word on the engine is never paused (`mode off` appears zero times in the log).

### D. The wake word and standby confuse more than they help

- Standby is invisible.
  After 45 s of quiet the mic drops to wake mode, the orb shows a muted microphone, and Friday still reacts to its name.
  You asked it exactly this: "How can you listen to me when the mic switch is off?"
  The HUD text that explains it is hidden when the HUD is folded.
- Standby transcribes everything said in the room with the large model.
  375 `mode wake` lines and 275 wake-mode transcripts of ordinary conversation are in the log, each shown on screen as `heard "..." (not the wake word)`.
  It costs GPU time all day and it feels like being listened to.
- The fuzzy match is too loose.
  Any word of four or more letters within two edits of "friday" wakes it, which includes `fridge`, `friar`, `frisky`, `frizzy`, `frilly` and `fray`, and the list carries `freddy` explicitly.
  Every fuzzy hit is also remembered as a new spelling, so a false positive teaches itself.
- `setMode('wake')` is called from several places without checking the current mode, so the log shows pairs of `mode wake` a second apart and the level meter flickers.
- 45 s is short for a working session: you say "keep an eye on it", look at the board, and it has gone to standby by the time you speak again.
  `assistant-plan.md` still says 25 s.

### E. It mishears the words that matter

The person speaking has an Indian accent and mixes in Hindi, which the prompt anticipates.
The transcripts show the domain words are the ones lost: `back lock` (backlog), `retreat` (retry), `up next`, `planned stage` (Plan stage), `Have a Friday` (Hey Friday).
`habits.vocabulary()` repairs project, task, label and member names, and the two words `Friday` and `whiteboard`, but no board or action vocabulary.
The labels that are on screen (the clickables) are sent to the brain but never to the transcriber.

### F. The voice is a robot, and that is also why the echo exists

Friday speaks with the Windows voice at rate 1.2.
`pickVoice` prefers Google voices, which only exist in Chrome, never in the desktop app.
A local neural voice is listed as still to do in `assistant-plan.md`; it is not a polish item, because a voice that plays through Web Audio is what lets echo cancellation work.

### G. The brain promises what it cannot do, and trips on the screen

- Friday says "I'll let you know once it's done" and "Will do" to standing instructions, then never does, because nothing proactive exists.
  In another turn it correctly says "I can't watch it in the background".
  Either the promise has to be kept or it has to stop being made.
- In one turn it navigated and clicked in the same action list.
  The click was refused server-side because the label came from the previous screen ("Could not click: there is no Generate with AI on this screen").
  The prompt tells it to press on the next turn; it does not always comply, and the person hears a failure for something that would have worked a second later.
- A screen look is two full passes with a cold CLI call, 14.4 s in the database.

### H. The code cannot be fixed safely as it stands

- `AssistantProvider.tsx` is 873 lines: the turn-taking machine (pending text, queue, echo, pause and silence timers, barge-in, wake hand-off) lives in a dozen refs inside a React component.
- The tests drive the Web Speech path only.
  The offline engine, which is the one the desktop uses, has one integration test.
  Nothing tests echo, the queue, partials, the wake hand-off, or the mixed-utterance case.
- There is no end-to-end test with audio.
  Chromium can be started with a WAV file as its microphone, which would run the real detector and the real Whisper in the pipeline.

## The plan

Six phases, ordered so that every behaviour change lands with a test that would have caught today's failure.
Phases 1 and 2 remove the echo, which is the complaint; 3 and 4 make it fast and natural; 5 and 6 fix the wake word and the brain.

### Phase 0: see the problem

**0.1 Voice end-to-end harness.**
Add `packages/e2e/src/voice.mjs`: start the server with a stubbed `/api/assistant/say`, launch Chromium with `--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>`, open the panel in voice mode, and assert what the stub received.
Fixtures under `packages/e2e/fixtures/voice/`: a spoken request, "Hey Friday" plus a request, a recording of Friday's own Windows voice saying a reply, and the reply followed by a person's words.
This runs the real detector and real Whisper on wasm; it is slow, so it runs in CI as its own job.

**0.2 One timing line per turn.**
Log a single structured line per turn from the renderer: speech end, transcript ready, request sent, reply received, first audio; and the same on the server for brain time and which path answered (API, warm, cold).
The Electron log already captures renderer lines that mention `friday voice`.
This is how every later step proves its number.

### Phase 1: a conversation you can test

**1.1 Extract the turn-taking machine.**
Move pending text, the queue, the pause and silence timers, echo detection, barge-in, and the wake hand-off out of `AssistantProvider.tsx` into a pure `conversation.ts` with no React and no `window`.
The provider becomes a thin adapter: engine events in, `send` and state out.
Behaviour does not change in this step; the existing voice tests must pass unchanged, and new unit tests pin the current behaviour, including the echo gaps, as `BUG` cases to be flipped in phase 2.

**1.2 Test the offline engine path.**
A fake `LocalListener` that emits the same callbacks as the real one, driven by scripted utterances with timestamps, so the provider can be tested with the engine the desktop actually uses.

### Phase 2: Friday stops hearing itself

**2.1 Echo guard against everything Friday said recently.**
Keep a rolling record of Friday's utterances with start and end times.
A transcript is an echo when it overlaps at least half its words with any utterance that ended within the last four seconds or is still playing.
When only the start of a transcript is echo, strip the echoed prefix and keep the rest, so "I'll let you know once it's done. the draft is ready, move it to backlog" becomes "the draft is ready, move it to backlog".
Barge-in cuts Friday off only on three or more words that survive the guard, never on a partial that matches what it is saying.
Apply the same guard to the Web Speech path.
Verified by the echo fixture from 0.1: zero requests reach the stub.

**2.2 Half-duplex safety net.**
While Friday is speaking and for one second after, raise the detector's speech threshold and drop any final that fails the guard, so a mumbled echo that slips the word test still does not become a turn.
Tunable; off in the browser where Web Speech already behaves differently.

### Phase 3: listen fast, never miss

**3.1 Whisper in a worker.**
Run the transcriber in a Web Worker (transformers.js supports it) with a message protocol for load, transcribe, and progress.
The main thread never blocks; the orb keeps moving during transcription.
Look at the `TypeError` and the three renderer crashes with the GPU path isolated in the worker, and report what was found.

**3.2 Partials that do not delay the final.**
Partial passes transcribe only the trailing six seconds of the segment, skip when a final is queued, and are cancelled at speech end.
A final never waits behind a partial.
Target: final transcript within 0.7 s of speech end on WebGPU for a five-second utterance.

**3.3 Send when the detector says so.**
On the offline engine the pause timer is 0 ms when the transcript reads complete and 250 ms otherwise, because the detector already waited.
Keep 650 ms for Web Speech.

**3.4 Bound the utterance and filter loops.**
Cap a segment at 20 s (`maxSpeechFrames`), and force a split with the audio so far.
Collapse runs of a repeated word or phrase; discard a transcript whose distinct-word share is below 0.3 with more than eight words.
Extend the hallucination filter to bracketed and parenthesised placeholders anywhere in the text.
Verified by a fixture of forty seconds of background speech: nothing reaches the stub, and by the "Friday times seventy" case as a unit test.

**3.5 Quiet the log.**
Pass `language: 'en'` in wake mode; in talk mode keep auto-detection but stop the warning through the library's logging control, or filter it before it reaches `app.log`.
The Electron log should keep real renderer errors visible.

**3.6 Domain vocabulary.**
Add a static lexicon to `habits.vocabulary()`: the column names, the statuses, the actions (retry, approve, reopen, start, stop, confirm, discard), the page names, and the words the transcripts have already lost.
Send the current clickable labels to `setVocabulary` too, so what is on screen is repaired the way names are.
Keep the microphone's chosen device on resume by passing `resumeStream` built on `micStream()`.

### Phase 4: a voice you would talk to

**4.1 Local neural voice.**
Speak with Kokoro-82M through transformers.js in the renderer, WebGPU when present and wasm otherwise, played through an `AudioContext` and synthesised sentence by sentence so the first sentence starts while the rest renders.
Fall back to `speechSynthesis` while the model downloads or where Web Audio is unavailable.
A voice picker joins the model and microphone selects in the panel.
Because the audio now plays inside Chromium, the echo canceller has its reference; measure the echo fixture with and without the software guard and record the result.
Rate 1.0.

**4.2 Stream the reply.**
Change the brain's output order: the spoken sentences come first as prose, the `FRIDAY_ASSIST` line with actions last.
The warm process already speaks stream-json; forward text deltas to the client over a chunked response or the existing SSE channel, and start speaking at the first sentence boundary.
Actions still run only when the marker arrives, and the turn's text in the database is what was finally said.
The API path streams the same way.
Target: first spoken word under 1.5 s after the request is sent on the warm path.

### Phase 5: the wake word and standby

**5.1 A cheap ear for standby.**
Wake mode uses `tiny.en` with a 6 s segment cap; the chosen model loads only when a conversation starts and stays cached.
Standby cost drops to a fraction, and the conversation model is untouched.

**5.2 A stricter match.**
Exact spellings, plus one edit for words of five or more letters; remove `freddy`; require the wake word in the first two words, or after a greeting.
Remember a new spelling only after the conversation it opened actually sent a request.
Unit tests list the words that must not wake it.

**5.3 Standby you can see.**
A fourth orb state, standby, with its own animation and the tooltip "Listening for Friday"; the muted icon is used only when the mic is really off.
The HUD line that says how to continue is shown folded too.
A soft two-note tone when the conversation drops to standby.
Silence timeout raised from 45 s to 120 s; `assistant-plan.md` updated to match.
The `heard "..."` pill shows only near misses (a word within two edits of the wake word) unless a debug toggle in the panel is on.

**5.4 No mode churn.**
`setMode` is a no-op when already in that mode; the preferences effect reacts only to the wake-word flag.

### Phase 6: the brain keeps up

**6.1 Always warm on the desktop.**
While the desktop app runs with the wake word on, the assistant's warm process is exempt from the idle reaper and re-spawned if it dies.
Prewarm fires on the wake-word chime as it does on panel open.
Measured by the timing line: the first turn after an hour idle takes the warm path.

**6.2 Keep the promises or stop making them.**
Implement proactive one-liners: the client already receives `draft_event`, `run_event` and `state` over SSE.
When the panel is open in voice mode and a draft finishes, a run asks a question, or a run you started ends, Friday says one line and, for a question, offers to read it.
The prompt is told which events Friday will announce and to promise nothing else; a standing instruction outside that set gets "I cannot watch that, ask me again later".

**6.3 Click after navigate in one turn.**
When a `click` follows a `navigate` in the same action list, the server passes it to the client as deferred instead of refusing it; the client runs it after navigation with the existing wait for the element and reports failure as it does now.

**6.4 Faster looks at the screen.**
Send the screenshot through the warm process by writing it to disk and allowing `Read` for the assistant key, so a look is one warm pass plus one file read, not a cold start.
Target under 4 s.

## How to execute

- One stacked branch per phase, as in the code quality program: `friday/voice-phase-0`, then `phase-1` off the end of `phase-0`, and so on.
  Land on top of the code quality branches, since they reformat and lint the same files.
- One commit per step; nothing pushed and no PR opened unless asked.
- Agents do the mechanical steps and never commit: sonnet for 0.2, 1.2, 3.3, 3.4, 3.5, 3.6, 5.2, 5.4, 6.1, 6.3 and the fixture recording in 0.1; the session model for 1.1, 2.1, 3.1, 4.1, 4.2 and 6.2, which are design work; the session model verifies (typecheck, lint, tests, the voice E2E) and commits.
- Every step ships with the test that would have caught the failure it fixes, and the timing line from 0.2 is quoted in the commit message where a number was the point.
- Verify on the machine as the person does: the desktop app, the wake word from across the room, the Windows voice playing through speakers, not headphones, because that is where the echo lives.

## Status

All six phases were implemented on 2026-09-05 as stacked branches `friday/voice-phase-0` to `friday/voice-phase-6`, one commit per step, on top of `friday/code-quality-phase-0`.
Nothing is pushed and no pull request is open.

What was verified on the final tree (`friday/voice-phase-6`):

| Check | Result |
|---|---|
| `npm run typecheck` (server, web, desktop) | clean |
| `packages/server` tests | 65 files, 631 tests, all pass |
| `packages/web` tests | 48 files, 572 tests, all pass |
| `packages/e2e` unit tests | 9 pass |
| `npm run build` (web, with the Whisper and Kokoro workers) | builds |
| Voice E2E (`npm run test:voice -w @friday/e2e`, real Chromium, real Whisper on wasm) | spoken request, wake word plus request, and echo scenarios pass; background talk stays a todo |
| `npm run lint` | 136 errors, all pre-existing on the base branch and none in files this program touched; the code quality program owns them |

Deviations from the plan worth knowing:

- The echo E2E fixture starts with the person speaking, because Friday has to have said something before an echo can be recognised.
- The E2E scenario "a room full of unrelated talk reaches the brain never" stays a `todo`.
  In talk mode every clean sentence is a request by design, so the scenario is really about standby, where the wake word gates everything; the repetition and hallucination filters it was written for are covered by unit tests.
- Steps 4.1 and 4.2 landed in one commit because they share `speech.ts` and the provider.
- Two problems the work surfaced were fixed on the way: the live event stream (`sse.ts`) delivered every project's run and draft events to every signed-in user, and is now scoped by membership; the git-spawning `gitops` tests timed out under load and got a timeout sized to process start-up.
- The neural voice defaults to on in the desktop app and off in a browser tab (90 MB download); the setting is in the typed panel.
- The wake-word hint, the deferred click, the keep-warm flag and the confirmed wake spellings are wired on both sides.
- The `TypeError` seen in the desktop log after the model loaded was not reproduced; moving the model stack into a worker means such a fault can no longer take the window down.

Not yet done: a session with the desktop app on speakers, saying "Hey Friday" from across the room, is the only check that exercises the real microphone, the real echo path and the neural voice together.
The timing line from step 0.2 is what to read after that session.

### Latency wave (2026-09-05, later)

Measured on the real desktop app after the six phases: 3.0 to 4.8 s from the end of speech to Friday's first word, plus the silence window.
The brain's first token was 2.2 to 3.7 s of that, and the final transcript waited up to 1.2 s behind a live-caption pass on the same worker.
Four changes landed on `friday/voice-latency`, one commit each:

- The brain answers on Haiku 4.5 through the machine's login and looks things up on Sonnet, each in its own warm process (`assistant_talk_model` and `assistant_query_model` settings override the defaults); replies are held under 25 words and the first sentence carries the answer.
- Captions run on the standby model in their own worker, so the final transcript on the conversation model never waits; each model is warmed with a second of silence after it loads; the silence window is 0.35 s when the phrase reads complete and 0.8 s otherwise.
- The neural voice speaks at 1.15 by default (`friday.tts.speed`, 0.8 to 1.5).
- A soft acknowledgement tick plays the moment a spoken request goes out.

The timing line now names the model per pass (`models`) and the lane per transcription (`lane=`), so the next session with the microphone can be read off `app.log` and `server.log`.

### Readiness wave (2026-09-06)

The person asked for the brain to be preloaded and for the app to show it.
The warm CLI processes now send a warm-up message as soon as they spawn, report cold, warming or ready on `GET /api/assistant/status`, and the app shows "Friday is waking up" until the brain is ready and "Friday is still waking up, one moment" when a request lands before that.

Reading the CLI's own transcript of the live process then showed why a warmed first turn still took 8.7 s to its first word: nothing restricted MCP, so the machine's Linear server (67 tools) was loaded into the brain, the model spent 5 s in extended thinking and then called a Linear tool before answering, and every turn carried a 42k-token system prompt.
Measured in isolation on Haiku with a warmed process: 0.75 to 1.0 s to first token as shipped; with `--mcp-config` of an empty file plus `--strict-mcp-config` and `MAX_THINKING_TOKENS=0` the thinking is gone and the prefix drops to 15k tokens; with Friday's own `--system-prompt` on top the prefix is 8.5k tokens and the first token arrives in about 0.7 s.
The brain therefore spawns as a plain brain: no MCP, no extended thinking, Friday's instructions as the system prompt, and only the per-turn message on the wire.

Two more defects surfaced from the transcripts once the brain was plain: the system prompt included the habits block, which changes after every clean turn, so the warm process was replaced (and the cache lost) on every turn; and with `Read` allowed the model wandered into files on ordinary questions.
Both are fixed: the system prompt is stable per user and habits travel in the per-turn message, and the talk and query processes have no tools at all (a screenshot turn takes the cold path with `Read`).

Measured on the live desktop app after these changes, typed turns, warm process:

| Stage | Before this wave | Now |
|---|---|---|
| Brain, request sent to first word | 2.2 to 3.7 s (Sonnet), 3.6 s (Haiku through the stock CLI) | 0.9 to 1.0 s |
| Brain, whole reply | 2.6 to 4.3 s | 1.3 to 1.4 s |
| First turn after the app opens | 9 to 13 s | 2 to 3 s, with "Friday is waking up" shown until the brain is ready |
| Warm processes per session | one per turn (respawned) | one for talking, one for lookups |
