import { useEffect, useRef, useState } from 'react';
import { AssistantCtx } from './assistantContext';
import { AssistantPanel } from './AssistantPanel';
import { contextFrom, type OverlayCommand, type OverlaySnapshot } from './overlayBridge';

// The floating window's whole page: the ordinary assistant panel, rendered
// against a mirror of the main window's assistant (overlayBridge.ts) instead of
// against a provider of its own. There is no router, no query client and no
// microphone here - every press leaves as a command and the main window acts on
// it, which is why the panel can be the same component in both windows.
//
// The window itself is transparent, frameless and always on top; it ignores the
// mouse so clicks land on whatever app is underneath, and only stops ignoring it
// while the pointer is actually over the widget. That is what the hover tracking
// below is for: with the mouse ignored the shell still forwards move events, so
// the page can see where the pointer is without being able to catch a click yet.

export function AssistantOverlay() {
  const snap = useMirroredAssistant();
  useInteractiveWhileHovered();
  useEscapeClosesIt(snap?.open ?? false);
  // The typed panel is the only part of the widget that needs the keyboard, so it
  // is the only part that takes it. The voice HUD stays focus-free: talking must
  // never pull the caret out of whatever the person was writing.
  useFocusWhileTyping(!!snap?.open && snap.mode === 'chat');
  if (!snap) return null;
  return (
    <AssistantCtx.Provider value={contextFrom(snap, send)}>
      <AssistantPanel />
    </AssistantCtx.Provider>
  );
}

const send = (cmd: OverlayCommand): void => window.friday?.sendOverlayCommand?.(cmd);

// Nothing is drawn until the main window has sent its first snapshot, which it
// does as soon as it sees the overlay is on - so an empty overlay means the main
// window is not up yet, and an empty transparent window is the right thing to be.
function useMirroredAssistant(): OverlaySnapshot | null {
  const [snap, setSnap] = useState<OverlaySnapshot | null>(null);
  useEffect(() => window.friday?.onOverlayState?.(setSnap), []);
  return snap;
}

// The window is shown with showInactive(), so it appears without stealing focus
// from whatever the person was doing - which is right for an orb and wrong for a
// text box: AssistantPanel focuses its input, but a window with no keyboard would
// send what is typed nowhere. So the keyboard is asked for while the typed panel is
// open and handed straight back when it closes, including on the way out.
function useFocusWhileTyping(typing: boolean): void {
  useEffect(() => {
    if (!typing) return;
    window.friday?.setOverlayFocused?.(true);
    return () => window.friday?.setOverlayFocused?.(false);
  }, [typing]);
}

// The panel says "Esc to close", and while it is being typed into the keyboard is
// this window's rather than the app's - so the key has to be answered here too.
function useEscapeClosesIt(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      send({ fn: 'closePanel', args: [] });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}

// Whether the pointer is over something the widget drew. Chromium still does its
// own hit testing for a forwarded move event, so the element under the pointer is
// the event's target; every piece of the panel carries data-friday-assistant
// already (the clickables scanner uses it to keep the assistant from pressing
// itself), so one attribute answers this for the orb, the pill, the HUD and the
// chat panel alike.
//
// Alike, but not exhaustively: the panel also draws outside its own tree. A
// Select's listbox goes through a Radix portal onto document.body, so the pointer
// over an option is over the widget while being nowhere inside it. In this window
// that is unambiguous - main.tsx renders nothing here but the overlay - so any
// popper on this page is the widget's own.
const POPPER = '[data-radix-popper-content-wrapper]';
const WIDGET = `[data-friday-assistant], ${POPPER}`;

// And while one of those is open, Radix puts pointer-events: none on the body, so
// the pointer over the panel itself reports <html> and nothing else. The widget is
// plainly in the middle of being used, so it keeps the mouse until the popup
// closes - which also means a click on the transparent backdrop dismisses the
// dropdown the way it does everywhere else, rather than falling through to the app
// behind and leaving it open.
const popupOpen = (): boolean => !!document.querySelector(POPPER);

const overWidget = (target: EventTarget | null): boolean =>
  (target instanceof Element && !!target.closest(WIDGET)) || popupOpen();

function useInteractiveWhileHovered(): void {
  const interactive = useRef(false);
  useEffect(() => {
    const setInteractive = (on: boolean) => {
      if (interactive.current === on) return;
      interactive.current = on;
      window.friday?.setOverlayInteractive?.(on);
    };
    // Where the pointer is now is the whole answer, and a move reports it, so this
    // is the only thing that ever decides the mouse is ours.
    const onMove = (e: MouseEvent) => setInteractive(overWidget(e.target));
    // The two ways the pointer stops reporting: it left the document, or the window
    // lost focus. Either means no further move is coming, so the mouse has to be
    // handed back explicitly or the window would keep swallowing clicks meant for
    // the app behind it. `mouseleave` does not bubble, so on the document it means
    // the document itself - which is why it is used here and `mouseout` is not:
    // that one fires for every boundary crossed inside the widget (the text box to
    // the send button, the orb to the pill), and treating those as a leave handed
    // the mouse back and took it again on each hover, with a click in the gap
    // falling through to whatever was underneath.
    const onLeave = () => setInteractive(false);
    window.addEventListener('mousemove', onMove);
    document.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onLeave);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('blur', onLeave);
      setInteractive(false);
    };
  }, []);
}
