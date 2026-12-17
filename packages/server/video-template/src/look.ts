import { fontStack, paceSeconds, rolesOf } from './brand';
import { theme } from './theme';

// The generated theme resolved once into what the scenes draw with.
export const colours = rolesOf(theme);
export const fonts = { display: fontStack(theme.fonts.display), body: fontStack(theme.fonts.body) };
export const pace = paceSeconds(theme.pace);

/** A length scaled to the frame: 1 unit is 1px on the short side of a 1080p frame. */
export function unit(width: number, height: number): number {
  return Math.min(width, height) / 1080;
}
