"use client";

import { useEffect } from "react";

/** When the dashboard first showed data in this page view (cached or fresh), for the speed report. */
export function markDashboardShown() {
  const w = window as unknown as { __btShown?: number };
  w.__btShown ??= performance.now();
}

/**
 * Measures how long this page took on this device (finding the server, connecting, first byte, scripts,
 * dashboard data) and sends one anonymous report, so slow loads can be traced to the network or the server.
 */
export function PerfReporter() {
  useEffect(() => {
    const send = () => {
      try {
        const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
        const js = res.filter((r) => r.initiatorType === "script" || r.name.endsWith(".js"));
        const slowest = [...res].sort((a, b) => b.duration - a.duration)[0];
        const states = res.filter((r) => r.name.includes("/api/state"));
        const state = states
          .slice(0, 3)
          .map((r) => {
            const server = r.serverTiming?.find((t) => t.name === "state")?.duration;
            return `${Math.round(r.duration)}ms${server !== undefined ? ` (server ${Math.round(server)})` : ""}`;
          })
          .join(", ");
        const c = (navigator as unknown as { connection?: { effectiveType?: string; rtt?: number; downlink?: number } }).connection;
        const d = (a?: number, b?: number) => (a && b && b >= a ? b - a : null);
        const body = {
          path: location.pathname.slice(0, 120),
          host: location.host,
          proto: nav?.nextHopProtocol,
          net: c ? `${c.effectiveType ?? "?"} rtt${c.rtt ?? "?"} ${c.downlink ?? "?"}Mbps` : undefined,
          dns: nav ? d(nav.domainLookupStart, nav.domainLookupEnd) : null,
          connect: nav ? d(nav.connectStart, nav.connectEnd) : null,
          tls: nav && nav.secureConnectionStart ? d(nav.secureConnectionStart, nav.connectEnd) : null,
          ttfb: nav ? d(nav.requestStart, nav.responseStart) : null,
          html: nav ? d(nav.responseStart, nav.responseEnd) : null,
          interactive: nav?.domInteractive ?? null,
          loaded: nav?.loadEventEnd || null,
          js_kb: Math.round(js.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
          slowest: slowest ? `${new URL(slowest.name).pathname.slice(-60)} ${Math.round(slowest.duration)}ms` : undefined,
          state: state || undefined,
          shown: (window as unknown as { __btShown?: number }).__btShown ?? null,
          ua: navigator.userAgent.replace(/\s+/g, " ").slice(0, 160),
        };
        const blob = new Blob([JSON.stringify(body)], { type: "application/json" });
        if (!navigator.sendBeacon?.("/api/client-perf", blob)) {
          void fetch("/api/client-perf", { method: "POST", body: blob, keepalive: true }).catch(() => undefined);
        }
      } catch {
        // measuring must never break the page
      }
    };
    // After the page and the first dashboard data have had time to arrive (or not).
    const timer = setTimeout(send, 20_000);
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(timer);
        send();
        document.removeEventListener("visibilitychange", onHide);
      }
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, []);
  return null;
}
