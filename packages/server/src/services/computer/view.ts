import type { Host } from './host.js';

// The one coordinate space the model sees: the pixels of the screenshot it is shown.
// The host speaks physical pixels, so every tool converts through these.

export const VIEW_LONG_EDGE = 1568;

type Rect = { x: number; y: number; w: number; h: number };

export function viewScale(host: Host): number {
  const primary = host.displays().find(d => d.primary) ?? host.displays()[0];
  if (!primary) return 1;
  const long = Math.max(primary.width, primary.height);
  if (long <= 0) return 1;
  return Math.min(1, VIEW_LONG_EDGE / long);
}

export function toPhysical(host: Host, x: number, y: number): { x: number; y: number } {
  const scale = viewScale(host);
  return { x: Math.round(x / scale), y: Math.round(y / scale) };
}

export function toView(host: Host, rect: Rect): Rect {
  const scale = viewScale(host);
  return {
    x: Math.round(rect.x * scale),
    y: Math.round(rect.y * scale),
    w: Math.round(rect.w * scale),
    h: Math.round(rect.h * scale),
  };
}
