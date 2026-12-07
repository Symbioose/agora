import fs from "node:fs";
import os from "node:os";
import { sessions } from "./db.js";
import { broadcast } from "./events.js";

/**
 * The machine under the agents: CPU, memory, swap, disk, load, and who is
 * eating it. Sampled from /proc and the root filesystem every few seconds,
 * pushed to owners over the events socket — when the cockpit lags, the
 * answer should be one glance away, not an ssh.
 *
 * Processes are tied back to agora sessions by AGORA_SESSION_ID in their
 * environment, never by their command line: a `claude` seen in `ps` could
 * be any of a dozen, and the flag it was launched with is not an identity.
 */

export interface SystemProcess {
  pid: number;
  /** /proc/<pid>/comm — the executable, not the argv. */
  name: string;
  /** Resident set, bytes. */
  rss: number;
  /** Percent of ONE core since the previous sample; null on the first. */
  cpu: number | null;
  /** The agora session this process belongs to, when it does. */
  session: { id: string; name: string } | null;
}

export interface SystemSample {
  at: number;
  cpus: number;
  /** Percent of all cores busy since the previous sample; null on the first. */
  cpu: number | null;
  load: [number, number, number];
  mem: { total: number; used: number; available: number };
  swap: { total: number; used: number };
  /** Percent of the last minute some task stalled waiting on memory / on a
   *  cpu (/proc/pressure, "some avg60"); null without PSI. A full swap is not
   *  lag by itself — idle pages park there; a stall is. */
  pressure: { memory: number | null; cpu: number | null };
  /** `available` is what an unprivileged writer can still use (statfs bavail),
   *  so used / (used + available) is the percent `df` shows. */
  disk: { total: number; used: number; available: number; path: string };
  /** Heaviest processes by resident memory. */
  top: SystemProcess[];
}

export const SAMPLE_INTERVAL_MS = 5_000;
const TOP_N = 8;

// --- parsers (pure, gated) ------------------------------------------------

/** /proc/meminfo → bytes. MemAvailable is what the kernel would free without
 *  swapping; "used" is total minus that, which is what a human means. */
export function parseMeminfo(text: string): { mem: SystemSample["mem"]; swap: SystemSample["swap"] } {
  const kb: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^(\w+):\s+(\d+)/.exec(line);
    if (m) kb[m[1]] = Number(m[2]) * 1024;
  }
  const total = kb.MemTotal ?? 0;
  const available = kb.MemAvailable ?? kb.MemFree ?? 0;
  const swapTotal = kb.SwapTotal ?? 0;
  return {
    mem: { total, used: Math.max(0, total - available), available },
    swap: { total: swapTotal, used: Math.max(0, swapTotal - (kb.SwapFree ?? 0)) },
  };
}

/** /proc/pressure/<resource> → the "some avg60" percent, null if absent. */
export function parsePressure(text: string | null): number | null {
  const m = text ? /^some .*?avg60=([\d.]+)/m.exec(text) : null;
  return m ? Math.round(Number(m[1])) : null;
}

/** The aggregate `cpu` line of /proc/stat → { busy, total } jiffies. */
export function parseCpuLine(text: string): { busy: number; total: number } {
  const line = text.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return { busy: 0, total: 0 };
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = n;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  return { busy: total - idle - iowait, total };
}

/** /proc/<pid>/stat → comm and cpu jiffies. The comm is in parentheses and
 *  may contain spaces, so split after the last ')'. */
export function parseProcStat(text: string): { comm: string; ticks: number } | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < 0) return null;
  const comm = text.slice(open + 1, close);
  const f = text.slice(close + 2).trim().split(/\s+/);
  // fields after comm: state(0) ppid(1) ... utime(11) stime(12)
  const utime = Number(f[11]);
  const stime = Number(f[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { comm, ticks: utime + stime };
}

/** Percent of all cores busy between two /proc/stat readings. */
export function cpuPercent(prev: { busy: number; total: number }, next: { busy: number; total: number }): number | null {
  const dt = next.total - prev.total;
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, Math.round(((next.busy - prev.busy) / dt) * 100)));
}

// --- the sampler ----------------------------------------------------------

const PAGE = 4096;
const HZ = 100; // Linux USER_HZ; /proc/<pid>/stat times are in these

interface ProcSeen {
  ticks: number;
  at: number;
  /** AGORA_SESSION_ID from environ, read once per pid (it never changes). */
  session: string | null;
}
const seen = new Map<number, ProcSeen>();
let prevCpu: { busy: number; total: number } | null = null;
let last: SystemSample | null = null;
let timer: NodeJS.Timeout | null = null;

const read = (p: string) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/** The session id a process was launched for, from its environment. Not
 *  readable for processes of other users; null then, which is right. */
function sessionOf(pid: number): string | null {
  const env = read(`/proc/${pid}/environ`);
  if (!env) return null;
  for (const kv of env.split("\0")) {
    if (kv.startsWith("AGORA_SESSION_ID=")) return kv.slice("AGORA_SESSION_ID=".length) || null;
  }
  return null;
}

function listProcesses(now: number, limit: number): SystemProcess[] {
  let pids: number[] = [];
  try {
    pids = fs
      .readdirSync("/proc")
      .filter((d) => /^\d+$/.test(d))
      .map(Number);
  } catch {
    return [];
  }
  const alive = new Set<number>();
  const rows: (SystemProcess & { ticks: number })[] = [];
  for (const pid of pids) {
    const statm = read(`/proc/${pid}/statm`);
    const stat = statm && read(`/proc/${pid}/stat`);
    if (!statm || !stat) continue;
    const parsed = parseProcStat(stat);
    if (!parsed) continue;
    alive.add(pid);
    const rss = Number(statm.split(" ")[1]) * PAGE;
    // kernel threads and tiny helpers are noise; skip anything under 8 MB
    if (!(rss >= 8 * 1024 * 1024)) continue;
    rows.push({ pid, name: parsed.comm, rss, cpu: null, session: null, ticks: parsed.ticks });
  }
  for (const pid of seen.keys()) if (!alive.has(pid)) seen.delete(pid);
  rows.sort((a, b) => b.rss - a.rss);
  const top = rows.slice(0, limit);
  const names = new Map<string, string>();
  for (const r of top) {
    const prev = seen.get(r.pid);
    if (prev) {
      const dt = (now - prev.at) / 1000;
      if (dt > 0) r.cpu = Math.max(0, Math.round(((r.ticks - prev.ticks) / HZ / dt) * 100));
    }
    const session = prev ? prev.session : sessionOf(r.pid);
    seen.set(r.pid, { ticks: r.ticks, at: now, session });
    if (session) {
      let name = names.get(session);
      if (name === undefined) {
        name = sessions.get(session)?.name ?? session;
        names.set(session, name);
      }
      r.session = { id: session, name };
    }
  }
  return top.map(({ ticks: _t, ...p }) => p);
}

/** `limit` widens the process list; the gate uses it to find itself on a busy box. */
export function sample(now = Date.now(), limit = TOP_N): SystemSample {
  const meminfo = parseMeminfo(read("/proc/meminfo") ?? "");
  const cpuNow = parseCpuLine(read("/proc/stat") ?? "");
  const cpu = prevCpu ? cpuPercent(prevCpu, cpuNow) : null;
  prevCpu = cpuNow;
  let disk: SystemSample["disk"] = { total: 0, used: 0, available: 0, path: "/" };
  try {
    const s = fs.statfsSync("/");
    const total = s.blocks * s.bsize;
    disk = { total, used: total - s.bfree * s.bsize, available: s.bavail * s.bsize, path: "/" };
  } catch {
    // no statfs here: the card shows nothing for the disk
  }
  const load = os.loadavg().map((l) => Math.round(l * 100) / 100) as [number, number, number];
  last = {
    at: now,
    cpus: os.cpus().length || 1,
    cpu,
    load,
    ...meminfo,
    pressure: { memory: parsePressure(read("/proc/pressure/memory")), cpu: parsePressure(read("/proc/pressure/cpu")) },
    disk,
    top: listProcesses(now, limit),
  };
  return last;
}

export function latest(): SystemSample {
  return last ?? sample();
}

export function start() {
  if (timer) return;
  sample();
  timer = setInterval(() => {
    try {
      broadcast({ type: "system", ...sample() }, { hostOnly: true });
    } catch {
      // a bad read on one tick is not worth a crash; the next tick retries
    }
  }, SAMPLE_INTERVAL_MS);
  timer.unref?.();
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}
