// The theme contract and the colour roles derived from it.
// src/theme.ts is generated (Friday rewrites it from the brand notes at every
// run start) and holds only what the notes say; this file turns that into the
// roles the scenes use, so the rules live in one place and the generator stays
// a plain lift of `name: #hex` lines and font names. See the README.

export type Pace = 'slow' | 'measured' | 'fast';

export interface PaletteColour {
  /** The name as the notes wrote it, e.g. "blue" or "bg". */
  name: string;
  /** #rgb or #rrggbb. */
  hex: string;
}

export interface FontSpec {
  /** The family name from the notes' Typography section. */
  family: string;
  /** Font files matched to that family, relative to public/, e.g. "brand/font/Inter.ttf". Empty means a system face. */
  files: string[];
}

export interface Theme {
  /** "notes" when generated from the brand notes, "fallback" when the notes (or a section) were missing. */
  origin: 'notes' | 'fallback';
  /** Every colour from the notes' Colours section, in order; the first is the primary. */
  palette: PaletteColour[];
  fonts: { display: FontSpec; body: FontSpec };
  /** From the notes' Motion section; absent means measured. */
  pace?: Pace;
}

export interface Roles {
  primary: string;
  background: string;
  text: string;
  muted: string;
  accent: string;
  /** Text drawn on the primary colour. */
  onPrimary: string;
}

const NEUTRAL_BACKGROUND = '#0f1115';
const NEUTRAL_PRIMARY = '#4c6ef5';

const ROLE_NAMES: Record<'background' | 'text' | 'muted' | 'accent', string[]> = {
  background: ['background', 'bg', 'canvas', 'base', 'surface', 'paper'],
  text: ['text', 'ink', 'foreground', 'fg', 'body'],
  muted: ['muted', 'subtle', 'faint', 'grey', 'gray'],
  accent: ['accent', 'secondary', 'highlight'],
};

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isHex(value: string): boolean {
  return HEX.test(value);
}

function rgb(hex: string): [number, number, number] {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map(c => c + c).join('');
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

// WCAG relative luminance, 0 (black) to 1 (white).
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map(c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on the given colour. */
export function readableOn(hex: string): string {
  return contrast(hex, '#ffffff') >= contrast(hex, '#111111') ? '#ffffff' : '#111111';
}

export function withAlpha(hex: string, alpha: number): string {
  const [r, g, b] = rgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const normal = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

function named(palette: PaletteColour[], role: keyof typeof ROLE_NAMES): string | undefined {
  const wanted = ROLE_NAMES[role];
  return palette.find(c => wanted.includes(normal(c.name)))?.hex;
}

// The role rules:
// primary is the first colour; background, text, muted and accent are the
// colour named for that role when there is one; otherwise background is a
// neutral dark, text is black or white by contrast, muted is the text at 70
// percent, and accent is the first unnamed colour after the primary.
export function rolesOf(theme: Theme): Roles {
  const palette = theme.palette.filter(c => isHex(c.hex));
  const primary = palette[0]?.hex ?? NEUTRAL_PRIMARY;
  const background = named(palette, 'background') ?? NEUTRAL_BACKGROUND;
  const text = named(palette, 'text') ?? readableOn(background);
  const taken = new Set([primary, background, text].map(h => h.toLowerCase()));
  const spare = palette.slice(1).find(c => !taken.has(c.hex.toLowerCase()) && !isRoleName(c.name))?.hex;
  return {
    primary,
    background,
    text,
    muted: named(palette, 'muted') ?? withAlpha(text, 0.7),
    accent: named(palette, 'accent') ?? spare ?? primary,
    onPrimary: readableOn(primary),
  };
}

function isRoleName(name: string): boolean {
  return Object.values(ROLE_NAMES).some(names => names.includes(normal(name)));
}

/** A CSS font-family value with a system fallback after the brand face. */
export function fontStack(font: FontSpec): string {
  const family = font.family.trim();
  const fallback = "system-ui, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
  return family ? `'${family.replace(/'/g, '')}', ${fallback}` : fallback;
}

/** Seconds for a fade or an entrance at the theme's pace. */
export function paceSeconds(pace: Pace | undefined): number {
  return pace === 'slow' ? 0.7 : pace === 'fast' ? 0.25 : 0.45;
}
