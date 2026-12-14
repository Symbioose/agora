import { useCallback, useEffect, useMemo, useState } from "react";
import { GaugeIcon, RefreshCwIcon, ServerIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, type SystemSample, type UsageAccount, type UsageSnapshot, type UsageWindow } from "@/api";
import { serverEvents } from "@/events";
import { HarnessIcon } from "./HarnessIcon";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/**
 * Plan usage, live: how much of each account's rate-limit windows is spent.
 *
 * Three accounts pay for the agents on this canvas — two Claude identities
 * and a Codex login — and each meters a 5-hour session, a weekly budget,
 * and (Claude) a weekly budget for the frontier model alone. The server
 * polls those on a cadence the providers tolerate and pushes every read
 * over the events socket; this hook keeps the latest one.
 */
export function useUsage() {
  const [snap, setSnap] = useState<UsageSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.usage().then(setSnap).catch(() => {});
    return serverEvents.subscribe((m) => {
      if (m.type === "usage") setSnap(m as unknown as UsageSnapshot);
    });
  }, []);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      setSnap(await api.refreshUsage());
    } catch {
      // the next broadcast will bring the numbers back
    } finally {
      setBusy(false);
    }
  }, []);

  return { snap, refresh, busy };
}

/** "2h 13m", "4d 3h", "1m" — a span of time, floored to the minute. */
export function span(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d >= 1) return `${d}d ${h % 24}h`;
  if (h >= 1) return `${h}h ${m % 60}m`;
  return `${Math.max(1, m)}m`;
}

/** How long until a window resets, or "now" once it has. */
export function resetsIn(at: number | null, now = Date.now()): string | null {
  if (at === null) return null;
  return at - now <= 0 ? "now" : span(at - now);
}

const BAR: Record<UsageWindow["severity"], string> = {
  normal: "bg-emerald-500 dark:bg-emerald-400/90",
  warning: "bg-amber-500 dark:bg-amber-300/90",
  critical: "bg-rose-500 dark:bg-rose-400/90",
};

const TEXT: Record<UsageWindow["severity"], string> = {
  normal: "text-foreground/80",
  warning: "text-amber-600 dark:text-amber-300",
  critical: "text-rose-600 dark:text-rose-300",
};

/** The one number worth a glance: the fullest window that is still gating
 *  a signed-in account — the session window first, since it is the one
 *  that stops work this afternoon. */
export function headline(accounts: UsageAccount[]): UsageWindow | null {
  let best: UsageWindow | null = null;
  for (const a of accounts) {
    if (!a.loggedIn) continue;
    for (const w of a.windows) {
      if (!best || w.percent > best.percent) best = w;
    }
  }
  return best;
}

export function WindowRow({ w, now, plan }: { w: UsageWindow; now: number; plan?: string | null }) {
  const left = resetsIn(w.resetsAt, now);
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2 text-[11px]">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {w.label}
          {plan && w.kind === "weekly" && !w.scope && (
            <span className="ml-1.5 rounded-full bg-accent px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-muted-foreground">
              {plan}
            </span>
          )}
          {w.active && (
            <span className="ml-1.5 text-[9px] uppercase tracking-wide text-muted-foreground/70">
              active
            </span>
          )}
        </span>
        <span className={cn("tabular-nums font-medium", TEXT[w.severity])}>{w.percent}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
        <div
          className={cn("h-full rounded-full transition-[width] duration-700", BAR[w.severity])}
          style={{ width: `${w.percent}%` }}
        />
      </div>
      <div className="text-[10px] text-muted-foreground/70">
        {left ? `resets in ${left}` : " "}
      </div>
    </div>
  );
}

function AccountCard({ a, now }: { a: UsageAccount; now: number }) {
  const stale = a.fetchedAt !== null && now - a.fetchedAt > 10 * 60_000;
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card/60 p-3 shadow-sm">
      <div className="flex items-center gap-2">
        <HarnessIcon harness={a.provider} size={14} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{a.label}</span>
        {a.plan && !a.windows.some((w) => w.kind === "weekly" && !w.scope) && (
          <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-muted-foreground">
            {a.plan}
          </span>
        )}
      </div>
      {a.email && (
        <p className="-mt-2 truncate text-[10px] text-muted-foreground/70">{a.email}</p>
      )}
      {a.windows.length > 0 ? (
        <div className="space-y-2.5">
          {a.windows.map((w) => (
            <WindowRow key={`${w.kind}:${w.scope ?? ""}`} w={w} now={now} plan={a.plan} />
          ))}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">{a.error ?? "no data yet"}</p>
      )}
      {a.windows.length > 0 && (a.error || stale) && (
        <p className="text-[10px] text-amber-600 dark:text-amber-300">
          {a.error ?? `last read ${span(now - (a.fetchedAt ?? now))} ago`}
        </p>
      )}
    </div>
  );
}

/** The machine's vitals: one GET, then every sample the server pushes. */
export function useSystem() {
  const [sys, setSys] = useState<SystemSample | null>(null);
  useEffect(() => {
    api.system().then(setSys).catch(() => {});
    return serverEvents.subscribe((m) => {
      if (m.type === "system") setSys(m as unknown as SystemSample);
    });
  }, []);
  return sys;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;
export const fmtBytes = (b: number) => (b >= 10 * GB ? `${Math.round(b / GB)} G` : b >= GB ? `${(b / GB).toFixed(1)} G` : `${Math.round(b / MB)} M`);

/** What percent of a resource counts as a problem. */
const sev = (pct: number, warn = 70, crit = 90): UsageWindow["severity"] =>
  pct >= crit ? "critical" : pct >= warn ? "warning" : "normal";

function Tile({ label, value, pct, severity, hint }: { label: string; value: string; pct: number | null; severity: UsageWindow["severity"]; hint?: string }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className={cn("shrink-0 tabular-nums font-medium", TEXT[severity])}>{value}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
        <div className={cn("h-full rounded-full transition-[width] duration-700", BAR[severity])} style={{ width: `${pct ?? 0}%` }} />
      </div>
      <div className="truncate text-[10px] text-muted-foreground/70">{hint ?? " "}</div>
    </div>
  );
}

/** CPU, memory, swap, disk, load — and the processes behind them, each tied
 *  to its agora session so "what is eating the box" has a name. */
export function SystemPanel({ className }: { className?: string }) {
  const sys = useSystem();
  if (!sys) return null;
  const pct = (used: number, total: number) => (total > 0 ? Math.round((used / total) * 100) : 0);
  const memPct = pct(sys.mem.used, sys.mem.total);
  const swapPct = pct(sys.swap.used, sys.swap.total);
  const diskPct = pct(sys.disk.used, sys.disk.used + sys.disk.available);
  const memStall = sys.pressure.memory ?? 0;
  const cpuStall = sys.pressure.cpu ?? 0;
  const loadPct = Math.min(100, Math.round((sys.load[0] / sys.cpus) * 100));
  return (
    <div className={cn("rounded-xl border border-border bg-card/60 p-3 shadow-sm", className)}>
      <div className="mb-3 flex items-center gap-2">
        <ServerIcon className="size-3.5 text-muted-foreground" />
        <span className="text-xs font-medium">Server</span>
        <span className="text-[10px] text-muted-foreground/70">{sys.cpus} cores</span>
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-5">
        <Tile label="CPU" value={sys.cpu === null ? "…" : `${sys.cpu}%`} pct={sys.cpu} severity={sev(sys.cpu ?? 0, 80, 95)} hint={cpuStall >= 10 ? `tasks waited ${cpuStall}% of the last minute` : `load ${sys.load.join(" · ")}`} />
        <Tile label="Load" value={`${sys.load[0]}`} pct={loadPct} severity={sev(loadPct, 80, 120)} hint={`of ${sys.cpus} cores`} />
        <Tile label="Memory" value={`${memPct}%`} pct={memPct} severity={sev(memPct)} hint={`${fmtBytes(sys.mem.used)} / ${fmtBytes(sys.mem.total)}`} />
        {sys.swap.total > 0 && (
          <Tile label="Swap" value={`${swapPct}%`} pct={swapPct} severity={sev(memStall, 5, 20)} hint={memStall >= 5 ? `stalled on memory ${memStall}% of the last minute` : `${fmtBytes(sys.swap.used)} / ${fmtBytes(sys.swap.total)} · no stall`} />
        )}
        <Tile label="Disk" value={`${diskPct}%`} pct={diskPct} severity={sev(diskPct, 80, 92)} hint={`${fmtBytes(sys.disk.used)} / ${fmtBytes(sys.disk.total)}`} />
      </div>
      {sys.top.length > 0 && (
        <table className="mt-3 w-full text-[11px]">
          <tbody>
            {sys.top.map((p) => (
              <tr key={p.pid} className="border-t border-border/50">
                <td className="w-[42%] max-w-0 truncate py-1 pr-2 font-mono text-foreground/80" title={`pid ${p.pid}`}>{p.name}</td>
                <td className="w-[28%] max-w-0 truncate py-1 pr-2 text-muted-foreground">{p.session ? p.session.name : ""}</td>
                <td className="py-1 pr-2 text-right tabular-nums text-muted-foreground">{p.cpu === null ? "" : `${p.cpu}%`}</td>
                <td className="py-1 text-right tabular-nums">{fmtBytes(p.rss)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** The grid of accounts, in the top-bar popover. */
export function UsagePanel({
  className,
  compact = false,
}: {
  className?: string;
  /** Popover sizing: fewer columns, tighter grid. */
  compact?: boolean;
}) {
  const { snap, refresh, busy } = useUsage();
  // countdowns tick by the minute; nothing here changes faster
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => setNow(Date.now()), [snap]);

  const accounts = snap?.accounts ?? [];
  return (
    <div className={cn("space-y-3", className)}>
      <div
        className={cn(
          "grid gap-3",
          compact
            ? "grid-cols-[repeat(auto-fit,minmax(13rem,1fr))]"
            : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
        )}
      >
        {accounts.map((a) => (
          <AccountCard key={`${a.provider}:${a.id}`} a={a} now={now} />
        ))}
        {snap && accounts.length === 0 && (
          <p className="text-sm text-muted-foreground">no accounts — sign in to one first</p>
        )}
      </div>
      <SystemPanel />
      <div className="flex items-center justify-between text-[10px] text-muted-foreground/70">
        <span>
          {snap?.polledAt
            ? `read ${span(now - snap.polledAt)} ago · every 3 min`
            : "reading…"}
        </span>
        <button
          type="button"
          onClick={refresh}
          disabled={busy}
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <RefreshCwIcon className={cn("size-3", busy && "animate-spin")} />
          refresh
        </button>
      </div>
    </div>
  );
}

/** Top-bar door: a ring with the fullest window, the whole grid on click. */
export function UsageGauge({ className }: { className?: string }) {
  const { snap } = useUsage();
  const top = useMemo(() => headline(snap?.accounts ?? []), [snap]);
  const pct = top?.percent ?? 0;
  const r = 6.5;
  const c = 2 * Math.PI * r;
  const stroke =
    top?.severity === "critical"
      ? "stroke-rose-500"
      : top?.severity === "warning"
        ? "stroke-amber-500"
        : "stroke-emerald-500";
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              aria-label="Plan usage"
              className={cn(
                "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground max-sm:px-1.5",
                className
              )}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0 -rotate-90">
                <circle cx="8" cy="8" r={r} fill="none" strokeWidth="2.2" className="stroke-muted-foreground/20" />
                <circle
                  cx="8"
                  cy="8"
                  r={r}
                  fill="none"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeDasharray={c}
                  strokeDashoffset={c * (1 - pct / 100)}
                  className={cn("transition-[stroke-dashoffset] duration-700", stroke)}
                />
              </svg>
              {/* the ring alone on a phone: the pills need the room */}
              {top ? <span className="max-sm:hidden">{pct}%</span> : <GaugeIcon className="size-3.5 max-sm:hidden" />}
            </PopoverTrigger>
          }
        />
        <TooltipPopup side="bottom">
          {top ? `${top.label} window at ${pct}% — plan usage` : "Plan usage"}
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup side="bottom" align="end" className="max-h-[85vh] w-[min(92vw,44rem)] overflow-y-auto p-3">
        <UsagePanel compact />
      </PopoverPopup>
    </Popover>
  );
}
