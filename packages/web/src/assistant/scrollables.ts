// Anything on screen Friday is allowed to scroll.
//
// The app has no single page scroll: the board is three columns that scroll
// independently, a task opens a modal with its own pane, chat has its own
// transcript. So "scroll down" only means something once the browser has said
// which regions exist, the same way clickables.ts says what can be pressed.
// The browser reads the regions that are visible and actually overflowing right
// now, sends their names with the turn, and scrolls the one the brain names
// back. A region is named by data-assistant-scroll where a page wants to be
// explicit, and by its own heading otherwise, so a new scrollable view is
// sayable without registering anything.

export type ScrollDirection = 'down' | 'up' | 'top' | 'bottom';
export type ScrollAmount = 'page' | 'bit';

export interface ScrollRequest {
  target?: string;
  direction: ScrollDirection;
  amount?: ScrollAmount;
}

// The name a page gives one of its scroll regions, on the region or any ancestor.
const NAMED = '[data-assistant-scroll]';
// Friday's own panel scrolls its log; that is not part of the screen it acts on.
const OWN_UI = '[data-friday-assistant]';
const OPTED_OUT = '[data-assistant="never"]';
// The box a region takes its fallback name from, and what inside it reads as a name.
const BOX = 'section, aside, article, dialog, [role="dialog"], main';
const HEADING = 'h1, h2, h3, h4, header';

// Below this a region is scrollable in principle but has nothing to scroll to.
const MIN_OVERFLOW = 24;
const MAX_REGIONS = 8;
const MAX_NAME = 40;
// A scroll can be aimed at a region the same turn navigated to.
const WAIT_MS = 1500;
const POLL_MS = 60;
// A screenful, and the nudge "scroll down a bit" asks for.
const PAGE = 0.9;
const BIT = 0.35;

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

function overflows(el: HTMLElement): boolean {
  if (el.scrollHeight - el.clientHeight < MIN_OVERFLOW) return false;
  const oy = window.getComputedStyle(el).overflowY;
  return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
}

function visible(el: HTMLElement): boolean {
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  if (typeof el.checkVisibility === 'function') return el.checkVisibility();
  const s = window.getComputedStyle(el);
  return s.display !== 'none' && s.visibility !== 'hidden';
}

// What the person would call this region: what the page named it, or the heading
// of the section it lives in. Regions with neither still get one name between
// them ("this page"), so "scroll down" works on a view nobody has labelled.
function regionName(el: HTMLElement): string {
  const named = el.closest<HTMLElement>(NAMED)?.getAttribute('data-assistant-scroll')?.trim();
  if (named) return named.slice(0, MAX_NAME);
  const heading = (el.closest(BOX) ?? el).querySelector(HEADING);
  const text = (heading?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, MAX_NAME) : 'this page';
}

// Every region on the current screen Friday may scroll, in the order they appear,
// so the first one is the main list of the view (Plan on the board).
//
// With one exception: the app shell's own sidebar sits before the page in the
// DOM, and "scroll down" never means the project list. So what is inside <main>
// is listed first, and the chrome around it after. A modal needs no such rule:
// Radix marks the rest of the page aria-hidden while one is open, which already
// leaves only the dialog's own panes.
const inMain = (el: HTMLElement): boolean => !!el.closest('main');

function regions(): { el: HTMLElement; name: string }[] {
  const found: { el: HTMLElement; name: string }[] = [];
  for (const el of Array.from(
    document.querySelectorAll<HTMLElement>('div, section, main, aside, article, ul, ol, [data-assistant-scroll]'),
  )) {
    if (el.closest(OWN_UI) || el.closest(OPTED_OUT)) continue;
    if (!overflows(el) || !visible(el)) continue;
    found.push({ el, name: regionName(el) });
    if (found.length >= MAX_REGIONS * 5) break;
  }
  const seen = new Set<string>();
  return (
    found
      // Stable, so document order decides between two regions of the same standing.
      .sort((a, b) => Number(inMain(b.el)) - Number(inMain(a.el)))
      // Two regions reading the same is one thing to say; the first one wins.
      .filter(r => {
        const key = norm(r.name);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_REGIONS)
  );
}

// The names sent with a turn.
export function collectScrollables(): string[] {
  return regions().map(r => r.name);
}

// Resolve the name the brain sent back, the same way clickables does: exact,
// then a prefix, then a containment. No name at all means the main region of
// this view, which is the first one reported.
function find(want: string | undefined): HTMLElement | null {
  const items = regions();
  if (!items.length) return null;
  const w = norm(want ?? '');
  if (!w) return items[0].el;
  return (
    (
      items.find(i => norm(i.name) === w) ??
      items.find(i => norm(i.name).startsWith(w)) ??
      items.find(i => norm(i.name).includes(w))
    )?.el ?? null
  );
}

function move(el: HTMLElement, req: ScrollRequest): void {
  const step = el.clientHeight * (req.amount === 'bit' ? BIT : PAGE);
  const top =
    req.direction === 'top'
      ? 0
      : req.direction === 'bottom'
        ? el.scrollHeight
        : el.scrollTop + (req.direction === 'up' ? -step : step);
  if (typeof el.scrollTo === 'function') el.scrollTo({ top, behavior: 'smooth' });
  else el.scrollTop = top;
}

// Scroll it, waiting a moment for it to appear so a turn can navigate and then
// scroll. Resolves false when it never does, so the person is told rather than
// left thinking the screen moved.
export function scrollRegion(req: ScrollRequest, waitMs = WAIT_MS): Promise<boolean> {
  return new Promise(resolve => {
    const deadline = Date.now() + waitMs;
    const attempt = () => {
      const el = find(req.target);
      if (el) {
        move(el, req);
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
