# @friday/computer

The host processes that let Friday operate the machine it runs on.
A host is one long-lived, hidden child process that reads requests on stdin and writes replies on stdout.
No native addon is involved, so nothing has to be rebuilt per Node or Electron version.

## The protocol

One JSON object per line, each way, declared in `src/protocol.ts`.
On start the host writes `{"event":"ready","platform":...,"displays":[...]}`.
A request is `{"id":1,"op":"screen.shot","args":{}}`.
A reply is `{"id":1,"ok":true,"result":...}` or `{"id":1,"ok":false,"error":"..."}`, matched to its request by `id`.
Every coordinate is a physical pixel of the virtual screen.
A screenshot carries `scale` (image pixels per physical pixel, at most 1), and converting between image space and physical space is the caller's job, never the host's.

`HostProcess` (`src/host.ts`) spawns a host hidden, numbers the requests, times each call out on its own, and starts a dead host again on the next call, at most `restartLimit` times a minute.
`hostForPlatform()` (`src/index.ts`) returns the right host for this machine, or an `UnsupportedHost` whose every call fails with the reason.

## The Windows host

`src/windows/script.ts` holds a Windows PowerShell 5.1 script as a string, so nothing ships as a separate resource.
The script compiles one C# class, `FridayHost`, with `Add-Type` at start, makes the process DPI aware, writes the ready line, and then answers ops through `user32` (`SendInput`, window enumeration), UI Automation and `System.Drawing`.
The host asks for per-monitor DPI awareness (v2) and falls back to `SetProcessDPIAware` on Windows older than 10 1703, where on a machine whose monitors use different scale factors the coordinates on a monitor scaled differently from the primary one can be off.
`spawnWindowsHost()` writes the script to a file named after its own hash and starts `powershell.exe -File` with it, keeping stdin free for the protocol.
`FRIDAY_COMPUTER_TESTS=1 npm test -w @friday/computer` runs the real host on a Windows machine; it reads the screen and the clipboard but never clicks or types.

## Adding a host

Write a program for the new platform that speaks the protocol above and answers the ops in `HostOp`.
Add a `spawn<Platform>Host()` beside `spawnWindowsHost()` that returns a `HostProcess` starting it, and route its `process.platform` value to it in `hostForPlatform()`.
Test it the way `test/windows.test.ts` does, gated behind `FRIDAY_COMPUTER_TESTS=1` on that platform.
