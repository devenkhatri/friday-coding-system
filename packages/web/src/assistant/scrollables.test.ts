import { describe, it, expect, afterEach } from 'vitest';
import { collectScrollables, scrollRegion } from './scrollables';

// jsdom has no layout, so an element's overflow has to be stated: scrollHeight is
// 0 there whatever the content is. These stand in for a column with more rows
// than fit, which is the only thing that makes a region worth scrolling.
function overflowing(el: Element, scrollHeight = 900, clientHeight = 300): void {
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  (el as HTMLElement).style.overflowY = 'auto';
}

afterEach(() => {
  document.body.innerHTML = '';
});

// Task #52: the app has no single page scroll - the board is three columns that
// scroll on their own - so what scrolls has to be read off the screen the same
// way what can be pressed is.
describe('collectScrollables', () => {
  it('lists the regions that actually overflow, by the name the page gave them', () => {
    document.body.innerHTML = `
      <main>
        <section data-assistant-scroll="Plan"><div id="plan"></div></section>
        <section data-assistant-scroll="Run console"><div id="runs"></div></section>
        <section data-assistant-scroll="Review"><div id="review"></div></section>
      </main>
    `;
    overflowing(document.getElementById('plan')!);
    overflowing(document.getElementById('runs')!);
    // Review has room for everything in it, so there is nothing to scroll there.
    overflowing(document.getElementById('review')!, 310, 300);
    expect(collectScrollables()).toEqual(['Plan', 'Run console']);
  });

  it('falls back to the heading of the section a region sits in', () => {
    document.body.innerHTML = `<main><section><h2>Memory</h2><div id="body"></div></section></main>`;
    overflowing(document.getElementById('body')!);
    expect(collectScrollables()).toEqual(['Memory']);
  });

  it("skips Friday's own panel, opted-out and hidden regions", () => {
    document.body.innerHTML = `
      <div data-friday-assistant><div id="log" data-assistant-scroll="Conversation"></div></div>
      <div data-assistant="never"><div id="secret" data-assistant-scroll="Secret"></div></div>
      <div aria-hidden="true"><div id="behind" data-assistant-scroll="Behind"></div></div>
      <main><div id="page" data-assistant-scroll="Board"></div></main>
    `;
    for (const id of ['log', 'secret', 'behind', 'page']) overflowing(document.getElementById(id)!);
    expect(collectScrollables()).toEqual(['Board']);
  });

  it('puts the page ahead of the shell around it, so the sidebar is never the default', () => {
    document.body.innerHTML = `
      <aside><div id="projects" data-assistant-scroll="Projects"></div></aside>
      <main><div id="plan" data-assistant-scroll="Plan"></div></main>
    `;
    overflowing(document.getElementById('projects')!);
    overflowing(document.getElementById('plan')!);
    expect(collectScrollables()).toEqual(['Plan', 'Projects']);
  });
});

describe('scrollRegion', () => {
  const board = () => {
    document.body.innerHTML = `
      <main>
        <div id="plan" data-assistant-scroll="Plan"></div>
        <div id="review" data-assistant-scroll="Review"></div>
      </main>
    `;
    const plan = document.getElementById('plan') as HTMLDivElement;
    const review = document.getElementById('review') as HTMLDivElement;
    for (const el of [plan, review]) {
      overflowing(el);
      el.scrollTo = ((opts: ScrollToOptions) => {
        el.scrollTop = opts.top ?? 0;
      }) as HTMLElement['scrollTo'];
    }
    return { plan, review };
  };

  it('moves the first region by a screenful when nothing was named', async () => {
    const { plan, review } = board();
    await expect(scrollRegion({ direction: 'down' })).resolves.toBe(true);
    expect(plan.scrollTop).toBe(270);
    expect(review.scrollTop).toBe(0);
  });

  it('takes a smaller step for "a bit", goes back up, and jumps to either end', async () => {
    const { plan } = board();
    await scrollRegion({ direction: 'down', amount: 'bit' });
    expect(plan.scrollTop).toBe(105);
    await scrollRegion({ direction: 'up', amount: 'bit' });
    expect(plan.scrollTop).toBe(0);
    await scrollRegion({ direction: 'bottom' });
    expect(plan.scrollTop).toBe(900);
    await scrollRegion({ direction: 'top' });
    expect(plan.scrollTop).toBe(0);
  });

  it('scrolls the region it was named, matching loosely', async () => {
    const { plan, review } = board();
    await expect(scrollRegion({ target: 'rev', direction: 'bottom' })).resolves.toBe(true);
    expect(review.scrollTop).toBe(900);
    expect(plan.scrollTop).toBe(0);
  });

  it('waits for a region the same turn navigated to, and gives up honestly', async () => {
    document.body.innerHTML = '';
    setTimeout(() => board(), 200);
    await expect(scrollRegion({ target: 'Plan', direction: 'down' }, 1500)).resolves.toBe(true);

    document.body.innerHTML = '';
    await expect(scrollRegion({ direction: 'down' }, 100)).resolves.toBe(false);
  });
});
