import { useEffect, useState } from "react";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "holt.theme";

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

export function readStoredTheme(storage?: Pick<Storage, "getItem">): ThemePreference {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    const raw = store?.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function writeStoredTheme(theme: ThemePreference, storage?: Pick<Storage, "setItem">): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    store?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota or private-mode errors; theme still works in memory.
  }
}

export function getSystemTheme(matchMediaFn?: (query: string) => MediaQueryList): ResolvedTheme {
  const matchMedia =
    matchMediaFn ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia.bind(window)
      : undefined);
  if (matchMedia === undefined) {
    return "light";
  }
  return matchMedia(DARK_MEDIA_QUERY).matches ? "dark" : "light";
}

export function resolveTheme(
  preference: ThemePreference,
  systemTheme: ResolvedTheme,
): ResolvedTheme {
  return preference === "system" ? systemTheme : preference;
}

export function applyTheme(resolved: ResolvedTheme, root?: HTMLElement): void {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : undefined);
  if (target !== undefined) {
    target.dataset["theme"] = resolved;
    const meta = target.ownerDocument.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const background = target.ownerDocument.defaultView
      ?.getComputedStyle(target)
      .getPropertyValue("--bg")
      .trim();
    if (meta && background) meta.content = background;
  }
}

export function subscribeSystemTheme(
  onChange: (systemTheme: ResolvedTheme) => void,
  matchMediaFn?: (query: string) => MediaQueryList,
): () => void {
  const matchMedia =
    matchMediaFn ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia.bind(window)
      : undefined);
  if (matchMedia === undefined) {
    return () => undefined;
  }
  const mql = matchMedia(DARK_MEDIA_QUERY);
  const handler = (event: MediaQueryListEvent): void => {
    onChange(event.matches ? "dark" : "light");
  };
  mql.addEventListener("change", handler);
  return () => {
    mql.removeEventListener("change", handler);
  };
}

export function initTheme(): ThemePreference {
  const preference = readStoredTheme();
  applyTheme(resolveTheme(preference, getSystemTheme()));
  return preference;
}

export function useTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readStoredTheme());
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme());

  const resolved = resolveTheme(preference, systemTheme);

  useEffect(() => {
    applyTheme(resolved);
  }, [resolved]);

  useEffect(() => {
    setSystemTheme(getSystemTheme());
    return subscribeSystemTheme((nextSystem) => {
      setSystemTheme(nextSystem);
    });
  }, []);

  const setPreference = (next: ThemePreference): void => {
    writeStoredTheme(next);
    setPreferenceState(next);
  };

  return { preference, resolved, setPreference };
}
