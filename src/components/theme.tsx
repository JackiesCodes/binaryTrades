"use client";

import { useEffect, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";

import { THEME_EVENT, applyTheme, resolveTheme, setThemeChoice, themeChoice, type Theme, type ThemeChoice } from "@/lib/theme";
import { cn } from "@/lib/utils";

/** The theme on screen now; re-renders when it changes. */
export function useTheme(): { theme: Theme; choice: ThemeChoice; setChoice: (c: ThemeChoice) => void } {
  const [choice, setChoiceState] = useState<ThemeChoice>("dark");
  const [theme, setTheme] = useState<Theme>("dark");
  useEffect(() => {
    const c = themeChoice();
    setChoiceState(c);
    setTheme(resolveTheme(c));
    const on = (e: Event) => setTheme((e as CustomEvent<Theme>).detail);
    window.addEventListener(THEME_EVENT, on);
    // "System" follows the device switching between light and dark.
    const mq = matchMedia("(prefers-color-scheme: light)");
    const sys = () => themeChoice() === "system" && applyTheme("system");
    mq.addEventListener("change", sys);
    return () => {
      window.removeEventListener(THEME_EVENT, on);
      mq.removeEventListener("change", sys);
    };
  }, []);
  return {
    theme,
    choice,
    setChoice: (c) => {
      setChoiceState(c);
      setThemeChoice(c);
    },
  };
}

const OPTIONS: { value: ThemeChoice; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

/** Light / Dark / System, as three buttons. */
export function ThemeSwitcher({ className }: { className?: string }) {
  const { choice, setChoice } = useTheme();
  return (
    <div role="radiogroup" aria-label="Appearance" className={cn("grid grid-cols-3 gap-1 rounded-xl bg-black/30 p-1 text-sm", className)}>
      {OPTIONS.map(({ value, label, icon: Icon }) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={choice === value}
          onClick={() => setChoice(value)}
          className={cn("flex min-h-10 items-center justify-center gap-1.5 rounded-lg", choice === value ? "bg-panel font-semibold text-ivory shadow-lift" : "text-muted-foreground hover:text-ivory")}
        >
          <Icon className="h-4 w-4" /> {label}
        </button>
      ))}
    </div>
  );
}

/** One button that flips between light and dark. */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setChoice } = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button type="button" onClick={() => setChoice(next)} aria-label={`Switch to ${next} mode`} title={`${next === "light" ? "Light" : "Dark"} mode`} className={className}>
      {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}
