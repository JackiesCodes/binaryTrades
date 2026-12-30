import { z } from "zod";

export const dynamic = "force-dynamic";

const ms = z.number().min(-1).max(600_000).nullable().optional();
const schema = z.object({
  path: z.string().max(120),
  host: z.string().max(80).optional(),
  proto: z.string().max(16).optional(),
  net: z.string().max(40).optional(),
  dns: ms,
  connect: ms,
  tls: ms,
  ttfb: ms,
  html: ms,
  interactive: ms,
  loaded: ms,
  js_kb: z.number().min(0).max(100_000).optional(),
  slowest: z.string().max(160).optional(),
  state: z.string().max(200).optional(),
  shown: ms,
  ua: z.string().max(160).optional(),
});

// One report per page view; a few per minute per address is plenty.
const recent = new Map<string, number[]>();

/** How long pages take on visitors' own devices, written to the server log as [perf] lines. No personal data. */
export async function POST(request: Request) {
  const ip = (request.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim() || "?";
  const now = Date.now();
  const times = (recent.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (times.length >= 10) return new Response(null, { status: 429 });
  recent.set(ip, [...times, now]);
  if (recent.size > 5000) recent.clear();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const r = parsed.data;
  const f = (v: number | null | undefined) => (v === null || v === undefined || v < 0 ? "-" : `${Math.round(v)}`);
  const country = request.headers.get("x-vercel-ip-country") ?? "?";
  const clean = (s?: string) => (s ?? "").replace(/[\r\n|]+/g, " ");
  console.info(
    `[perf] ${clean(r.path)} on ${clean(r.host)} from ${country} via ${clean(r.net) || "?"} ${clean(r.proto)}` +
      ` | dns ${f(r.dns)} connect ${f(r.connect)} tls ${f(r.tls)} first-byte ${f(r.ttfb)} html ${f(r.html)} ms` +
      ` | usable ${f(r.interactive)} loaded ${f(r.loaded)} dashboard-shown ${f(r.shown)} ms | js ${r.js_kb ?? "-"} KB` +
      ` | slowest ${clean(r.slowest) || "-"} | data ${clean(r.state) || "-"} | ${clean(r.ua)}`,
  );
  return new Response(null, { status: 204 });
}
