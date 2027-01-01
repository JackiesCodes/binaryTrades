"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * A small ⓘ next to a label: press it to read the explanation, press anywhere else (or Esc) to close.
 * Keeps forms short; warnings and errors stay on the page, not in here.
 */
export function InfoTip({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  const [at, setAt] = useState<{ top: number; left: number; width: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!at) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e.target instanceof Node && (panel.current?.contains(e.target) || button.current?.contains(e.target))) return;
      setAt(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close);
    document.addEventListener("keydown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("touchstart", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [at]);

  const toggle = (e: React.MouseEvent) => {
    // Inside a <label>, a press would otherwise focus the field.
    e.preventDefault();
    e.stopPropagation();
    if (at) return setAt(null);
    const r = button.current!.getBoundingClientRect();
    const width = Math.min(288, window.innerWidth - 16);
    setAt({ top: r.bottom + 6, left: Math.max(8, Math.min(r.left + r.width / 2 - width / 2, window.innerWidth - width - 8)), width });
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={toggle}
        aria-label={`About ${label}`}
        aria-expanded={Boolean(at)}
        className={cn(
          "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full align-middle text-muted-foreground transition-colors hover:text-ivory max-lg:h-7 max-lg:w-7",
          at && "text-profit",
          className,
        )}
      >
        <Info className="h-3.5 w-3.5" />
      </button>
      {at &&
        createPortal(
          <div
            ref={panel}
            role="note"
            style={{ top: at.top, left: at.left, width: at.width }}
            className="fixed z-[60] rounded-xl border border-white/10 bg-panel px-3 py-2.5 text-xs leading-relaxed text-ivory shadow-glass"
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}
