/**
 * Choices kept on this device only (Settings → Appearance & data): data saver, how often open
 * pages refresh, and how amounts are shown on phones. The theme lives in lib/theme.ts.
 */
export const DEVICE_KEY = "bt:device";
export const DEVICE_EVENT = "bt:device";

export interface DevicePrefs {
  /** Refresh every 60 s, no animations, and leave running the bots to the server. */
  data_saver: boolean;
  /** Seconds between dashboard refreshes (ignored with data saver on: then 60). */
  refresh: 15 | 30 | 60;
  /** "rounded": amounts of 1,000 and more without cents on phones. */
  amounts: "full" | "rounded";
}

export const DEFAULT_DEVICE: DevicePrefs = { data_saver: false, refresh: 15, amounts: "full" };

/** Runs in <head> before paint so animations are already off with data saver. */
export const DEVICE_BOOT = `(function(){try{var p=JSON.parse(localStorage.getItem("${DEVICE_KEY}")||"{}");document.documentElement.classList.toggle("data-saver",!!p.data_saver)}catch(e){}})();`;

let cached: DevicePrefs | null = null;

export function devicePrefs(): DevicePrefs {
  if (cached) return cached;
  if (typeof window === "undefined") return DEFAULT_DEVICE;
  try {
    const raw = JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "{}") as Partial<DevicePrefs>;
    cached = {
      data_saver: raw.data_saver === true,
      refresh: raw.refresh === 30 || raw.refresh === 60 ? raw.refresh : 15,
      amounts: raw.amounts === "rounded" ? "rounded" : "full",
    };
  } catch {
    cached = DEFAULT_DEVICE;
  }
  return cached;
}

export function setDevicePrefs(patch: Partial<DevicePrefs>): DevicePrefs {
  const next = { ...devicePrefs(), ...patch };
  cached = next;
  try {
    localStorage.setItem(DEVICE_KEY, JSON.stringify(next));
  } catch {
    // not kept: still applies until the page is closed
  }
  document.documentElement.classList.toggle("data-saver", next.data_saver);
  window.dispatchEvent(new CustomEvent(DEVICE_EVENT, { detail: next }));
  return next;
}

/** Milliseconds between dashboard refreshes on this device. */
export function pollMs(p: DevicePrefs = devicePrefs()): number {
  return (p.data_saver ? 60 : p.refresh) * 1000;
}

/** Whether amounts should drop their cents here (rounded, on a phone-sized screen). */
export function roundAmounts(): boolean {
  if (typeof window === "undefined") return false;
  return devicePrefs().amounts === "rounded" && window.matchMedia("(max-width: 639px)").matches;
}
