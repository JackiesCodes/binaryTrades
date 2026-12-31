"use client";

import { useState } from "react";

import { useDashboard } from "@/components/app/dashboard-context";
import { useFeedback } from "@/components/app/feedback";
import { api } from "@/lib/client";

/** The emergency stop: pauses every bot and closes every open position. */
export function useKillSwitch() {
  const { state, refresh } = useDashboard();
  const { confirm, toast } = useFeedback();
  const [busy, setBusy] = useState(false);
  const on = state?.settings?.kill_switch ?? false;

  const toggle = async () => {
    const ok = await confirm(
      on
        ? {
            title: "Release the kill switch?",
            description: "Bots stay paused until you start each one again.",
            confirmLabel: "Release",
          }
        : {
            title: "Activate kill switch?",
            description:
              "Every bot pauses and every open position closes — including positions from other EAs on your MT5 accounts.",
            confirmLabel: "Stop everything",
            danger: true,
          },
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api("/api/kill-switch", "POST", { on: !on });
      await refresh();
      toast(on ? "Kill switch released" : "Kill switch active — all bots paused", on ? "success" : "error");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  return { on, busy, toggle, ready: Boolean(state) };
}
