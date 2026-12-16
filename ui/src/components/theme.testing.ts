import { vi } from 'vitest';

/** A controllable `prefers-color-scheme` (jsdom has no matchMedia). */
export function stubSystemTheme(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener)
  };
  vi.stubGlobal('matchMedia', () => query);
  return {
    listeners,
    set(next: boolean) {
      query.matches = next;
      for (const listener of [...listeners]) listener();
    }
  };
}
