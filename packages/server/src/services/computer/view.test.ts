import { describe, it, expect } from 'vitest';
import { FakeHost } from '../../test/fakeHost.js';
import { toPhysical, toView, viewScale, VIEW_LONG_EDGE } from './view.js';

describe('view space', () => {
  it('scales a 2560x1440 display to the long edge', () => {
    expect(viewScale(new FakeHost())).toBe(VIEW_LONG_EDGE / 2560);
  });

  it('round-trips within one pixel', () => {
    const host = new FakeHost();
    for (const [x, y] of [
      [0, 0],
      [100, 200],
      [1567, 881],
    ]) {
      const p = toPhysical(host, x, y);
      const r = toView(host, { x: p.x, y: p.y, w: 0, h: 0 });
      expect(Math.abs(r.x - x)).toBeLessThanOrEqual(1);
      expect(Math.abs(r.y - y)).toBeLessThanOrEqual(1);
    }
  });

  it('is 1 for a small display and when there are no displays', () => {
    const host = new FakeHost();
    host.shown = [{ id: 'd0', x: 0, y: 0, width: 1280, height: 720, scale: 1, primary: true }];
    expect(viewScale(host)).toBe(1);
    expect(toPhysical(host, 5, 6)).toEqual({ x: 5, y: 6 });
    host.shown = [];
    expect(viewScale(host)).toBe(1);
  });
});
