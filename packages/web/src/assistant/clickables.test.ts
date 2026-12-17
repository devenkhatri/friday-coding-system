import { describe, it, expect, afterEach, vi } from 'vitest';
import { collectClickables, clickByLabel } from './clickables';

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

// Task #43: the browser's own read of what is on screen is the whole surface
// Friday can reach, so what it collects and what it will press have to agree
// with what a person would actually see and be allowed to click.
describe('collectClickables', () => {
  it('lists visible, enabled, non-destructive buttons, menu items, links and tabs', () => {
    document.body.innerHTML = `
      <button>Save</button>
      <a href="/x">Open project</a>
      <div role="menuitem">Duplicate task</div>
      <div role="tab">Board</div>
    `;
    expect(collectClickables()).toEqual(['Save', 'Open project', 'Duplicate task', 'Board']);
  });

  it('skips disabled, hidden, opted-out and Friday-own elements', () => {
    document.body.innerHTML = `
      <button disabled>Rename</button>
      <button aria-disabled="true">Archive</button>
      <button hidden>Hidden button</button>
      <button style="display:none">Invisible</button>
      <button data-assistant="never">Run everything</button>
      <div data-friday-assistant><button>Send</button></div>
      <button>Save</button>
    `;
    expect(collectClickables()).toEqual(['Save']);
  });

  it('excludes destructive or irreversible actions by label', () => {
    document.body.innerHTML = `
      <button>Delete task</button>
      <button>Sign out</button>
      <button>Reset password</button>
      <button>Keep this one</button>
    `;
    expect(collectClickables()).toEqual(['Keep this one']);
  });

  it('prefers aria-label, then text, then title, and truncates to 60 chars', () => {
    document.body.innerHTML = `
      <button aria-label="Aria wins">Text loses</button>
      <button title="Title used">   </button>
      <button>${'x'.repeat(80)}</button>
    `;
    const names = collectClickables();
    expect(names[0]).toBe('Aria wins');
    expect(names[1]).toBe('Title used');
    expect(names[2]).toHaveLength(60);
  });

  it('deduplicates repeated labels, keeping the first', () => {
    document.body.innerHTML = `
      <button>Start</button>
      <button>start</button>
      <div role="tab">Start</div>
    `;
    expect(collectClickables()).toEqual(['Start']);
  });

  it('caps the list at 40 entries', () => {
    document.body.innerHTML = Array.from({ length: 50 }, (_, i) => `<button>B${i}</button>`).join('');
    expect(collectClickables()).toHaveLength(40);
  });
});

describe('clickByLabel', () => {
  it('clicks an exact match immediately', async () => {
    document.body.innerHTML = '<button>Improve</button><button>Improve with AI</button>';
    const onClick = vi.fn();
    document.querySelector('button')!.addEventListener('click', onClick);
    await expect(clickByLabel('Improve')).resolves.toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('falls back to a prefix match, then a containment match', async () => {
    document.body.innerHTML = '<button>Improve with AI</button>';
    await expect(clickByLabel('Improve with')).resolves.toBe(true);

    document.body.innerHTML = '<button>Duplicate task</button>';
    await expect(clickByLabel('task')).resolves.toBe(true);
  });

  it('waits for an element that appears after a delay, then clicks it', async () => {
    const clicked = vi.fn();
    setTimeout(() => {
      const b = document.createElement('button');
      b.textContent = 'Duplicate task';
      b.addEventListener('click', clicked);
      document.body.appendChild(b);
    }, 200);
    await expect(clickByLabel('Duplicate task', 1500)).resolves.toBe(true);
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('resolves false when nothing matches before the deadline', async () => {
    document.body.innerHTML = '';
    await expect(clickByLabel('Nothing here', 100)).resolves.toBe(false);
  });
});
