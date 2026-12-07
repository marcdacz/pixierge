import { useEffect, useRef, useState } from "react";
export type Theme = "dark" | "light";
const storageKey = "pixierge.theme";
export function useTheme(initialTheme: Theme = "dark", persist = false) {
  const [theme, setTheme] = useState<Theme>(() => {
    if (persist) {
      try {
        const saved = localStorage.getItem(storageKey);
        if (saved === "light" || saved === "dark") return saved;
      } catch {
        /* Browsing remains available when storage is restricted. */
      }
    }
    return initialTheme;
  });
  const previous = useRef(initialTheme);
  useEffect(() => {
    if (previous.current !== initialTheme) {
      previous.current = initialTheme;
      setTheme(initialTheme);
    }
  }, [initialTheme]);
  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (persist) {
      try {
        localStorage.setItem(storageKey, next);
      } catch {
        /* Session preference still works. */
      }
    }
  }
  return { theme, toggleTheme };
}
