import { cancelRender, continueRender, delayRender, staticFile } from 'remotion';
import type { FontSpec, Theme } from './brand';

// Loads the theme's font files through the FontFace API (the scripted form of
// an @font-face rule) from public/ before any frame is captured. A file the
// theme names that fails to load stops the render: a cut in the wrong face is
// a wrong cut, not a fallback.

interface Descriptors {
  weight: string;
  style: 'normal' | 'italic';
}

const WEIGHTS: [RegExp, string][] = [
  [/thin|hairline/i, '100'],
  [/extra-?light|ultra-?light/i, '200'],
  [/light/i, '300'],
  [/medium/i, '500'],
  [/semi-?bold|demi-?bold/i, '600'],
  [/extra-?bold|ultra-?bold/i, '800'],
  [/black|heavy/i, '900'],
  [/bold/i, '700'],
];

// A variable font covers every weight; a static file says its weight in its name.
export function descriptorsFor(file: string): Descriptors {
  const name = file.split('/').pop() ?? file;
  const style = /italic|oblique/i.test(name) ? 'italic' : 'normal';
  if (/\[|variable|-vf\b/i.test(name)) return { weight: '100 900', style };
  const hit = WEIGHTS.find(([re]) => re.test(name));
  return { weight: hit ? hit[1] : '400', style };
}

async function loadFamily(font: FontSpec): Promise<void> {
  const family = font.family.trim();
  if (!family) return;
  for (const file of font.files) {
    const face = new FontFace(family, `url('${staticFile(file)}')`, descriptorsFor(file));
    try {
      await face.load();
    } catch (err) {
      throw new Error(`The font file ${file} for "${family}" did not load: ${String(err)}`);
    }
    document.fonts.add(face);
  }
}

export function loadThemeFonts(theme: Theme): void {
  const handle = delayRender('Loading the brand fonts');
  Promise.all([loadFamily(theme.fonts.display), loadFamily(theme.fonts.body)])
    .then(() => continueRender(handle))
    .catch((err: unknown) => cancelRender(err instanceof Error ? err : new Error(String(err))));
}
