import React, { createContext, useContext, useEffect, useState } from 'react';

type Theme = 'dark' | 'light';

const THEME_KEY = 'friday.theme';
const ACCENT_KEY = 'friday.accent';

// The default accent (indigo) lives in the base tokens; the rest re-point the
// accent variables via [data-accent] blocks in index.css. Swatches show the
// dark-theme value; each accent has a matched light-theme shade.
export const ACCENTS: { id: string; label: string; swatch: string }[] = [
  { id: 'indigo', label: 'Indigo', swatch: '#6e8bff' },
  { id: 'violet', label: 'Violet', swatch: '#8b5cf6' },
  { id: 'emerald', label: 'Emerald', swatch: '#059669' },
  { id: 'amber', label: 'Amber', swatch: '#d97706' },
  { id: 'rose', label: 'Rose', swatch: '#f43f5e' },
  { id: 'sky', label: 'Sky', swatch: '#0ea5e9' },
];

function readStoredTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function readStoredAccent(): string {
  try {
    const a = localStorage.getItem(ACCENT_KEY) ?? 'indigo';
    return ACCENTS.some(x => x.id === a) ? a : 'indigo';
  } catch {
    return 'indigo';
  }
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle('dark', theme === 'dark');
}

function applyAccent(accent: string) {
  if (accent === 'indigo') document.documentElement.removeAttribute('data-accent');
  else document.documentElement.setAttribute('data-accent', accent);
}

interface ThemeCtx {
  theme: Theme;
  toggleTheme: () => void;
  accent: string;
  setAccent: (a: string) => void;
}
const ThemeContext = createContext<ThemeCtx>({
  theme: 'dark',
  toggleTheme: () => {},
  accent: 'indigo',
  setAccent: () => {},
});
export const useTheme = () => useContext(ThemeContext);

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>(readStoredTheme);
  const [accent, setAccentState] = useState<string>(readStoredAccent);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);
  useEffect(() => {
    applyAccent(accent);
  }, [accent]);

  const toggleTheme = () => {
    setTheme(t => {
      const next = t === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        /* private mode */
      }
      return next;
    });
  };

  const setAccent = (a: string) => {
    if (!ACCENTS.some(x => x.id === a)) return;
    setAccentState(a);
    try {
      localStorage.setItem(ACCENT_KEY, a);
    } catch {
      /* private mode */
    }
  };

  return <ThemeContext.Provider value={{ theme, toggleTheme, accent, setAccent }}>{children}</ThemeContext.Provider>;
}
