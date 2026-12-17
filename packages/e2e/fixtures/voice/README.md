# Voice fixtures

These WAV files are the microphone in the voice end-to-end tests.
Chromium is launched with `--use-file-for-fake-audio-capture=<wav>%noloop`, so whatever is in the file is what the voice detector hears and what Whisper transcribes: `packages/e2e/src/voice.mjs` drives it and `packages/e2e/test/voice.test.mjs` asserts what reached the brain.
Every file is mono 16-bit PCM at 16 kHz, which is the format Chromium's fake capture and Whisper both want, and each one opens with a second and a half of silence because the engine only opens the microphone once the model has loaded.
Microsoft David is the person and Microsoft Zira is Friday, so `echo.wav` really is Friday's voice coming back through the microphone rather than the same voice twice.

`request.wav` is a plain request, `wake-request.wav` says the wake word and the request in one breath, `echo.wav` is a whole loop (the person asks, Friday's answer plays back, the person speaks again), and `background.wav` is forty seconds of a conversation about nothing to do with Friday.

## Running the tests

Run them with `npm run build` first (the harness serves `packages/web/dist`) and then `npm run test:voice -w @friday/e2e` from the repository root.
They are not part of `npm test`, because the first run downloads about 40 MB of Whisper weights from the Hugging Face hub and every run pays real time for the audio to play.
The browser profile is kept in `e2e-evidence/voice/profile`, so the weights are downloaded once per machine; delete that directory to test the cold path.
Set `FRIDAY_VOICE_HEADED=1` to watch it happen in a real window.

## Regenerating

Run `make-fixtures.ps1` on Windows with PowerShell, which speaks the sentences through `System.Speech` and joins the clips with exact silences.
The sentences live at the bottom of that script; change them there rather than editing the audio, so the fixtures can always be rebuilt.
