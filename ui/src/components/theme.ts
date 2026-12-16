/*
 * Theme plumbing shared by the React AppNav and the vanilla mountAppNav, so
 * both builds resolve and remember the theme the same way.
 */

export type ThemeChoice = 'light' | 'dark' | 'system';

/** localStorage key holding the visitor's choice. Public: pre-paint scripts read it. */
export const THEME_STORAGE_KEY = 'rsc:theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';

/** The saved choice, or null when there is none (or storage is unavailable). */
export function readStoredTheme(): ThemeChoice | null {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' || value === 'system' ? value : null;
  } catch {
    return null;
  }
}

export function storeTheme(theme: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage blocked or full: the choice still applies until the page reloads.
  }
}

export function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DARK_QUERY).matches
    : false;
}

/** Call `onChange` whenever the OS theme flips. Returns the unsubscribe function. */
export function watchSystemTheme(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(DARK_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}
