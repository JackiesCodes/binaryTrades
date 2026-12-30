/** Light / dark mode, kept on this device. "system" follows the phone or computer setting. */
export type ThemeChoice = "dark" | "light" | "system";
export type Theme = "dark" | "light";

export const THEME_KEY = "bt:theme";
export const THEME_EVENT = "bt-theme";
/** Browser bar colour per theme (the page background). */
export const THEME_COLOR: Record<Theme, string> = { dark: "#0B120F", light: "#F6F2E6" };

/**
 * Runs in <head> before anything is drawn, so a light-mode page never flashes dark.
 * Kept tiny and self-contained (it is inlined as a string).
 */
export const THEME_BOOT = `(function(){try{var c=localStorage.getItem("${THEME_KEY}")||"dark";var l=c==="light"||(c==="system"&&matchMedia("(prefers-color-scheme: light)").matches);var d=document.documentElement;d.classList.toggle("light",l);var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute("content",l?"${THEME_COLOR.light}":"${THEME_COLOR.dark}")}catch(e){}})();`;

export function themeChoice(): ThemeChoice {
  try {
    const c = localStorage.getItem(THEME_KEY);
    return c === "light" || c === "system" ? c : "dark";
  } catch {
    return "dark";
  }
}

export function resolveTheme(choice: ThemeChoice): Theme {
  if (choice !== "system") return choice;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function applyTheme(choice: ThemeChoice) {
  const theme = resolveTheme(choice);
  document.documentElement.classList.toggle("light", theme === "light");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[theme]);
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: theme }));
}

export function setThemeChoice(choice: ThemeChoice) {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // not kept: still applied for this visit
  }
  applyTheme(choice);
}

/** The colours in use now, for canvas charts that can't read CSS variables. */
export function themeColors() {
  const css = getComputedStyle(document.documentElement);
  const rgb = (v: string, a = 1) => `rgba(${css.getPropertyValue(v).trim().split(/\s+/).join(",")},${a})`;
  return {
    profit: rgb("--c-profit"),
    loss: rgb("--c-loss"),
    gold: rgb("--c-gold"),
    text: rgb("--c-ivory", 0.72),
    grid: rgb("--c-hi", 0.06),
  };
}

/** Flip light ↔ dark from whatever is on screen. */
export function toggleTheme() {
  setThemeChoice(document.documentElement.classList.contains("light") ? "dark" : "light");
}
