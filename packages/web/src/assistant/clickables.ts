// Anything on screen Friday is allowed to press.
//
// The assistant has an action for everything worth doing to the data, but the UI
// always has more: a menu item, a tab, a link, a button that only exists on one
// screen. Rather than a hardcoded entry per element, the browser reads what is
// clickable on the current screen, sends the labels with the turn, and clicks
// the one the brain names back. Nothing else can be reached, so the list here is
// the whole surface: keep it to things a person can see and safely press.

// Roles a person would click. Inputs and text fields are deliberately absent:
// filling a field is dictation, not a click, and belongs to phase 5.
const SELECTOR = [
  'button',
  'summary',
  'a[href]',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="switch"]',
].join(', ');

// Friday's own orb, HUD and panel are not part of the screen it acts on.
const OWN_UI = '[data-friday-assistant]';
// Anything a page wants kept away from the assistant, however it is labelled.
const OPTED_OUT = '[data-assistant="never"]';

// Destructive or irreversible presses stay behind the actions that ask first
// (delete_task, stop_all) instead of being one misheard word away. Matched on
// the visible label, so "Delete project" and "Sign out" never reach the brain.
const DESTRUCTIVE =
  /\b(delete|remove|discard|destroy|erase|revoke|reset|uninstall|stop all|sign out|log out|logout)\b/i;

const MAX_CLICKABLES = 40;
const MAX_LABEL = 60;
// A click can be aimed at something that is not on screen yet: the menu the
// previous click opened, or the page the same turn navigated to.
const WAIT_MS = 1500;
const POLL_MS = 60;

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

function isVisible(el: HTMLElement): boolean {
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  // checkVisibility knows about display:none ancestors and content-visibility;
  // jsdom has neither it nor layout, so the fallback checks what it can.
  if (typeof el.checkVisibility === 'function') return el.checkVisibility();
  const s = window.getComputedStyle(el);
  return s.display !== 'none' && s.visibility !== 'hidden';
}

function isEnabled(el: HTMLElement): boolean {
  return !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true';
}

// The name a person would say: what a screen reader would announce, cheaply.
function label(el: HTMLElement): string {
  const aria = el.getAttribute('aria-label') ?? '';
  const text =
    aria.trim() || (el.textContent ?? '').replace(/\s+/g, ' ').trim() || (el.getAttribute('title') ?? '').trim();
  return text.slice(0, MAX_LABEL);
}

// Every element on the current screen Friday may press, with the label it goes by.
function eligible(): { el: HTMLElement; name: string }[] {
  const out: { el: HTMLElement; name: string }[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(SELECTOR))) {
    if (el.closest(OWN_UI) || el.closest(OPTED_OUT)) continue;
    if (!isEnabled(el) || !isVisible(el)) continue;
    const name = label(el);
    if (!name || DESTRUCTIVE.test(name)) continue;
    out.push({ el, name });
  }
  return out;
}

// The labels sent with a turn. Deduplicated, because two chips reading "Start"
// are one thing to say; the first one wins, which is the one nearest the top.
export function collectClickables(): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const { name } of eligible()) {
    const key = norm(name);
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    if (names.length >= MAX_CLICKABLES) break;
  }
  return names;
}

// Resolve the label the brain named back. Exact first, then a prefix, then a
// containment, so "Improve" finds "Improve with AI" but never prefers it over an
// exact "Improve".
function find(want: string): HTMLElement | null {
  const items = eligible();
  const w = norm(want);
  return (
    (
      items.find(i => norm(i.name) === w) ??
      items.find(i => norm(i.name).startsWith(w)) ??
      items.find(i => norm(i.name).includes(w))
    )?.el ?? null
  );
}

// Press it, waiting a moment for it to appear. Resolves false when it never does,
// so the person is told rather than left thinking Friday clicked something.
export function clickByLabel(text: string, waitMs = WAIT_MS): Promise<boolean> {
  return new Promise(resolve => {
    const deadline = Date.now() + waitMs;
    const attempt = () => {
      const el = find(text);
      if (el) {
        el.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        el.click();
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      window.setTimeout(attempt, POLL_MS);
    };
    attempt();
  });
}
