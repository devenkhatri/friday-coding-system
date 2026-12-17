# Friday assistant

The assistant is a conversation that can do everything the UI does.
You open it, talk (or type), and it acts: create and move tasks, start and stop runs, answer what is waiting, open pages, read things out.
It feels like a conversation because the microphone stays open for the whole session, not for one utterance at a time.

## The conversation model

- A tap on the orb (phone or desktop), `Ctrl+K`, or later a wake word opens a session.
- The mic stays open. Friday detects when you stop talking (about a second of silence) and sends what you said.
- It acts, answers out loud in one short sentence, and is already listening again while it speaks.
- Speaking over it interrupts it.
- The session ends when you say "that's all" (or similar) or tap the mic off; staying quiet for 120 seconds drops the mic to standby (or off, without a wake word) rather than ending the conversation.
- Context carries across turns: "open the login task" then "move it to ready" works because the brain resumes the same Claude session.
- Asking for a task does not create one: it starts a draft that an agent writes, which waits in the Drafting part of the Plan column until a human confirms it into Backlog.
  Friday knows that lifecycle, sees the drafts in its snapshot and in `query search` and `query board`, and says "that one is still drafting" instead of "there is no such task".
- A drafting ticket can be kept or binned by voice: `confirm_draft` puts a finished one in Backlog and `discard_draft` throws one away, the same two presses a person makes on the dialog in front of them.
  Discarding is immediate and saves nothing, so the brain is told to do it only on a plain instruction ("discard this", "close it", "cancel this ticket") and to ask when it is not sure which ticket was meant.
- Whiteboards are sayable too: the snapshot lists the project's sessions by name, `start_whiteboard` opens a new one from an idea, and `delete_whiteboard` throws one away with its plan and its whole discussion, the same press the Delete button makes.
  It takes the whiteboard open on the Plan page (`context.whiteboard_id`, read from `?session=`) when none is named, and navigates back to the list when that is the one that went.
  Deleting cannot be undone, so the brain asks "Delete the whiteboard 'X'?" first and acts on the yes, and asks which when nothing is open and nothing was named.

## Acting is scoped to the screen, reading is not

Acting stays where the person is.
Every action's `task_id` is the number on the board they have open, so nothing can be changed in a project they are not looking at.

Reading has no reason to be that narrow, because a spoken question is as likely to be about another project as about this one.
`query` therefore resolves its own project - by id, by name or by prefix, since someone speaking says "the payments project", not "#3" - and takes a task named from anywhere the way the app writes it, `PAY-7`.
A bare `task_id` number still means the project on screen, so nothing about the current context changes.

What can be read: a task with its spec, subtasks, latest run and comments (`task`); everything that ever happened on it, run by run, question by question (`history`); one run stage by stage, finished or not (`run`); a project's board (`board`), its active runs (`runs`), its workflows and their stages (`workflows`), its repositories and branches (`repos`); every project with what is on it (`projects`); a whiteboard's discussion and its plan documents (`whiteboard`); what Friday has learned, by tier (`memory`); and tasks, drafting tickets and whiteboards by words, in one project or in all of them with `project_id: "all"` (`search`).
With no project open the snapshot itself carries a line per project, so "how is everything going" is answered without a lookup at all.

Two things bound it.
Membership is the wall: `projectRole` gates every lookup exactly as `requireProject` does on the routes, so this reaches no further than the pages the person can already open - and the cross-project questions in the snapshot are filtered the same way.
And every branch is a `SELECT` or a file read: no lookup writes, and the columns that hold secrets - the settings table, GitHub access tokens, password hashes - are never selected.
A lookup's answer is capped at 6000 characters, because it is pasted into the second pass of the same turn.

## Architecture

- **Ears (browser)**: `packages/web/src/assistant/speech.ts` wraps continuous Web Speech recognition and speech synthesis.
  Chrome on desktop and Android are the reference; iOS Safari will get a native wrapper later.
- **Brain (server)**: `packages/server/src/services/assistant.ts`.
  Each turn sends what was said plus a snapshot of the app (projects, the current project's tasks, waiting questions, active runs, members, labels, workflows) to Claude on the machine's login.
  The reply is one line to say plus a list of actions in a `FRIDAY_ASSIST` marker.
  Data actions run against the same services the routes use, with the same rules a click would have.
  UI actions (navigate, open task) return to the browser that asked.
  A `query` action is answered in a second pass of the same turn, so reading a task out costs two CLI calls at most; it reads across every project the person belongs to, and only ever reads.
- **Eyes (desktop)**: `look_at_screen` asks the shell for a still of the primary display.
  The server cannot take it, so the turn comes back with `needs_screen` and nothing said, the app captures the screen, and the same thing is said again with the picture attached.
  It is Friday's own decision to look, never every turn, and it is read-only: Friday can see the screen, it cannot click on it.
  With an API key the image goes inline; otherwise it is written beside the turn's transcript and the CLI reads it from disk.
  In a browser tab there is no screen to take, and the snapshot says so.
- **Face (browser)**: `AssistantProvider.tsx` owns the state machine (idle, listening, thinking, speaking) and `AssistantPanel.tsx` renders the orb, the conversation, the action chips, and the composer.

## The floating widget (desktop)

On the desktop the widget is not inside Friday's window at all: it is a transparent, frameless, always-on-top window of its own at the bottom right of the primary display, so the assistant is on screen whether the workspace is open, minimised or in the tray.

It is a mirror, not a second assistant.
The microphone, the wake word, the voice, the turn-taking machine and the conversation with the server all stay in the main window - there is one ear and one mouth on a machine, and forking them would mean two conversations racing each other.
`overlayBridge.ts` is the seam: the main window publishes its whole assistant context minus the functions (`snapshotOf`) after every change, the overlay renders the ordinary `AssistantPanel` against that copy (`contextFrom`), and every press, typed line and preference change comes back as a command the main window applies to the real context (`applyCommand`).
The panel itself does not know which window it is in; the one thing it had to give up is `useNavigate`, which is now `navigate` on the assistant context, because the overlay window has no routes in it.

The window is bigger than the widget on purpose and ignores the mouse, so clicks land on whatever app is underneath; it takes the mouse back only while the pointer is over something the widget drew (`data-friday-assistant`).
"Drew" includes what it drew outside itself: a dropdown's listbox goes through a Radix portal onto `document.body`, so it is over the widget while being nowhere inside it - and while one is open Radix makes the body untouchable, so the pointer over the panel reports `<html>` and nothing else.
An open popup therefore keeps the mouse until it closes, which is also what lets a click on the transparent backdrop dismiss it the way it does everywhere else.
In this window that is unambiguous, because nothing but the overlay is rendered into it.
It never takes focus on its own - appearing must not interrupt what the person was doing - with one exception: the typed panel, because a text box with no keyboard sends what is typed nowhere, so the overlay asks for focus while that panel is open and hands it back when it closes.
The main window's `backgroundThrottling` is off so a hidden window still keeps the conversation's pause and silence timers honest.

That window is infrastructure for the widget, not a document: it is the only thing with a microphone, a conversation and a command sink in it, so while the overlay is on, closing the workspace hides it whatever "keep running when the window closes" says - a destroyed window behind a widget still on screen is an ornament that throws.
Should it be gone anyway, the shell brings it back hidden and holds the message: `sendToAssistant` resurrects and queues, `sendToPage` drops what the page can re-read for itself, and `win` is nulled on `closed` so a stale handle is never touched.
The queue waits for the page to say it is listening (`friday:ready`) rather than for it to load, because the preload registers a channel only when the web app subscribes to it - a message in between is dropped without a sound.

Being asked a question leaves the workspace alone; Friday *acting* on it does not.
A page opened, a button pressed or a column scrolled behind a window the person cannot see is work done in secret - Friday would say "opened it" over a screen that never changed, and a click aimed at a page they cannot see can even come back as "I could not find it on this screen".
So `showWorkspace()` brings the window forward before any of `navigate`, `open_task`, `click`, `scroll`, `close_draft` or `confirm_draft` runs, and before a chip pressed in the overlay opens its task.
It is decided before any of them run rather than after, so the window is already up while React routes and while a click waits for its element.
Raising it takes the keyboard too, so a conversation being typed into the overlay is given it straight back.
Turning it off in Settings (or the tray) puts the orb back inside Friday's window; only one of the two is ever on screen.

## The shortcut and the wake word

Both are preferences of the machine, in the shell's `desktop-prefs.json`, changed under Settings > Personal > Voice assistant.

The shortcut is recorded by pressing it: `hotkey.ts` turns the key press into the accelerator Electron's `globalShortcut` wants and refuses a combination with no modifier, which would otherwise swallow that key in every other app.
The shell asks the OS whether it can have the combination before it is saved, and falls back to the default rather than leaving a machine with no way to talk.
Holding the shortcut talks and letting go sends: Electron's global shortcut has no key-up event, but Windows and X11 repeat the combination while the keys stay down, so the release is the moment those repeats stop - generously waited for on the first gap, tightly after.
A released key ends the sentence at once rather than after the usual pause (`Conversation.endUtterance`), waits up to `RELEASE_TAIL_MS` for a final the transcriber is still working on, and closes the ear behind it; the answer is still read out, because a turn remembers that it was spoken rather than asking whether the ear is still open when the reply lands.
Pressing the shortcut again inside that tail cancels it, so the hold being started is never closed by the release before it (`clearRelease` in `startMic`).

The other mode is pressing it twice: once to start, again to stop.
The shell cannot tell the two presses apart - it has no idea whether the microphone is live - so it sends one `toggle` and the window decides, ending the utterance exactly as a released key does when it is already listening.
That is also the only mode a macOS hot key can offer, because it fires once per press and never repeats, so there is no release to read: `HOLD_SUPPORTED` in the shell is what decides, the heuristic is never used where it cannot work whatever the saved preference says, holding is the default only where it can, and Settings does not offer a choice the machine would quietly ignore (`holdToTalkSupported` in `hotkey.ts`).

The wake word is a phrase, "Hey Friday" by default, and `wakePhrase.ts` is the one place that matches it - the offline engine, the turn-taking machine and standby's "heard ..." pill all read it from there.
Only the last word of the phrase has to be heard; the greeting in front of it is tolerated in any spelling Whisper invents.
Everything the widget says about it comes from the same module, through `wakeNames()`: the switch shows the whole phrase, and "Listening for ..." and `Say "..."` name the last word, because that is the part that actually works.
Those labels read the phrase out of the preferences the overlay snapshot carries rather than out of `wakePhrase.ts`'s own state - the overlay window has no provider in it to have told that module anything - so the two windows can never disagree about what wakes it.
The known spellings of "Friday" and the weekday guard that keeps "see you on Friday" from waking it belong to that word alone, so a custom wake word gets the plain one-edit tolerance and nothing it has no business with.

## Pressing what is on screen

The catalogue covers everything worth doing to the data, but a screen always has more: a menu item, a tab, a one-off button.
`clickables.ts` reads the current screen when a turn is sent - buttons, menu items, tabs, links and the other clickable roles - and sends their visible labels as `context.clickables`.
The snapshot lists them, the brain names one back with a `click` action, and the browser presses it.
Nothing is registered per element, so a new button anywhere in the app is sayable the day it ships.

What is deliberately not on that list: Friday's own orb and panel, hidden or disabled elements, anything inside `data-assistant="never"`, and destructive labels (delete, remove, discard, reset, stop all, sign out), which stay behind the actions that ask for confirmation first.
Where something destructive is worth saying out loud, it gets an action of its own rather than a place on that list: `discard_draft` is why "close this ticket" works on the New Task dialog even though its X is not a clickable.
A form is the other exception to pressing by label: it holds what the person has typed, so `draftDialog.ts` lets the open New Task dialog register its own Close and Create, the turn reports which draft is open in `context.draft`, and `close_draft` / `confirm_draft` run those handlers - edits included - instead of the server acting behind the dialog's back.
The server only accepts a label the browser reported, so a misheard word cannot reach something that was never on the list.
A click waits up to a second and a half for its element, so a turn can open a menu and press what is inside it; if it never appears, the person is told instead of being left thinking it happened.

## Scrolling what is on screen

The app has no single page scroll: the board is three columns that scroll independently, a task opens a modal with its own pane, chat has its own transcript.
So `scrollables.ts` does for scrolling what `clickables.ts` does for pressing.
It reads the regions that are visible and actually overflowing when a turn is sent and names each one - by `data-assistant-scroll` where a page wants to be explicit (Plan, Run console, Review, Task, Chat), and by the heading of the section it sits in otherwise - as `context.scrollables`.

The snapshot lists them in the order they sit on screen, and `scroll {"direction":"down"|"up"|"top"|"bottom","target"?,"amount"?:"page"|"bit"}` moves one.
Leaving `target` out means the first region listed, which is the main list of the view: Plan on the board, the task pane with a task open.
What is inside `<main>` is listed before the shell around it, so the project list in the sidebar is scrollable by name but is never what a plain "scroll down" means; a modal needs no such rule, because Radix marks the rest of the page `aria-hidden` while one is open and it drops out of the list by itself.
`down` and `up` move by a screenful, or a third of one with `amount: "bit"`; `top` and `bottom` jump to the end.
Scrolls are dispatched with clicks, in order and after any navigation, and wait for their region the same way, so "open the board and scroll to the bottom" is one turn.

## Phases

1. Brain, command bar, and voice conversation in the browser. Shipped.
2. Electron shell: tray, global hotkey, always-on "Hey Friday" wake word, one-click installer, auto-update. Shipped; offline Whisper engine, warm CLI process for fast turns, live streaming partials, voice-first HUD, and the floating overlay with a customisable shortcut and wake word (see above).
3. Capacitor wrapper for iPhone (continuous mic on iOS). Not started.
4. Habit learning: corrections become `assistant`-tier lessons injected into the brain's prompt, reinforced by clean turns and demoted by repeat corrections; vocabulary repair of transcripts from project, task, label and teammate names; learned wake-word spellings; confidence-based confirmations. Shipped (`services/habits.ts`).
5. Conversation rhythm. Shipped: the newest thing said wins (a reply overtaken by new speech is shown, not spoken; everything said meanwhile is answered once), adaptive end-of-utterance (quick when the phrase reads complete, patient mid-sentence), fillers dropped, "wait" holds the floor, "never mind" drops what was about to go, a soft tick on hand-back, no spoken filler, echo of Friday's own voice ignored, watchdogs so nothing said is ever lost.
6. Still to do: streaming the reply (first sentence spoken while the rest is written), a local neural voice (Piper or Kokoro), proactive one-liners when a run needs an answer, dictation into Friday's own fields, per-user voice settings.

Telegram and other messaging channels are deliberately out of scope.
