/** Time-zone helpers shared by the server and the browser. */

/** The local calendar date (YYYY-MM-DD) and hour at `at` in a time zone; UTC for an unknown zone. */
export function localTime(at: Date, timeZone: string | null | undefined): { date: string; hour: number; weekday: number } {
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(at);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = fmt(timeZone || "UTC");
  } catch {
    parts = fmt("UTC");
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  // 0 = Sunday, from the local calendar date itself.
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return { date, hour: Number(get("hour")), weekday };
}

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}


/** The trading day (YYYY-MM-DD) at `at`: in the user's chosen zone, else UTC. */
export function tradingDay(timeZone: string | null | undefined, at = new Date()): string {
  return localTime(at, timeZone).date;
}
