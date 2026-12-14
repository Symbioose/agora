import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import * as accounts from "./accounts.js";
import { broadcast } from "./events.js";

/**
 * Plan usage — the rate-limit windows of every account the agents run under.
 *
 * Claude Code (Pro/Max) meters three things: a rolling 5-hour session, a
 * weekly budget across models, and a weekly budget scoped to one model
 * (today "Fable"). Codex (ChatGPT plans) meters two: a 5-hour and a weekly
 * window. Neither CLI writes these anywhere agora could read them live, so
 * agora asks the same endpoints the CLIs ask, with the tokens the CLIs left
 * on disk, and never refreshes a token itself: an expired one is reported
 * as such, and the next terminal opened on that account renews it.
 *
 * Polling is deliberately slow. Anthropic's usage endpoint throttles hard
 * (a wrong User-Agent lands you in a bucket that 429s for hours), and the
 * numbers move at the pace of a working session, not of a dashboard.
 */

export interface UsageWindow {
  /** session = the 5-hour window; weekly = all models; weekly_model = one
   *  model's own weekly budget (scope names it). "other" never leaves the parser. */
  kind: "session" | "weekly" | "weekly_model" | "other";
  label: string;
  /** e.g. "Fable" for a model-scoped weekly window. */
  scope: string | null;
  /** 0..100 of the window used. */
  percent: number;
  /** Epoch ms when the window resets, when the provider says. */
  resetsAt: number | null;
  /** The window currently gating requests (Anthropic flags one). */
  active: boolean;
  severity: "normal" | "warning" | "critical";
}

export interface UsageAccount {
  provider: "claude" | "codex" | "antigravity";
  /** Claude: the account id ("" = default). Codex: "codex". Antigravity: "antigravity". */
  id: string;
  label: string;
  email: string | null;
  plan: string | null;
  loggedIn: boolean;
  /** Epoch ms of the last successful read; null before the first. */
  fetchedAt: number | null;
  /** Why the numbers are missing or stale. */
  error: string | null;
  windows: UsageWindow[];
}

export interface UsageSnapshot {
  accounts: UsageAccount[];
  /** Epoch ms of the last poll, successful or not. */
  polledAt: number | null;
}

/** Community-verified safe cadence for the Anthropic endpoint. */
export const POLL_INTERVAL_MS = 180_000;
/** A manual refresh sooner than this is a no-op returning the cache. */
export const REFRESH_COOLDOWN_MS = 45_000;

type Fetch = typeof fetch;

const severityOf = (pct: number, given?: string | null): UsageWindow["severity"] => {
  if (given === "critical" || given === "warning") return given;
  if (pct >= 90) return "critical";
  if (pct >= 70) return "warning";
  return "normal";
};

const toEpoch = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};

const pct = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : 0;

// --- Claude --------------------------------------------------------------

/** The shape of /api/oauth/usage as observed on 2026-09-04 (Max plan). The
 *  `limits` array is the authoritative list; the older top-level fields
 *  (`five_hour`, `seven_day`, `seven_day_opus`…) are kept as a fallback for
 *  accounts whose response predates it. */
export function parseClaudeUsage(body: unknown): UsageWindow[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const out: UsageWindow[] = [];
  const limits = Array.isArray(b.limits) ? (b.limits as Record<string, unknown>[]) : [];
  for (const l of limits) {
    const scope = l.scope as { model?: { display_name?: string | null } } | null | undefined;
    const model = scope?.model?.display_name ?? null;
    const kind: UsageWindow["kind"] =
      l.kind === "session"
        ? "session"
        : l.kind === "weekly_all"
          ? "weekly"
          : l.kind === "weekly_scoped"
            ? "weekly_model"
            : "other";
    if (kind === "other") continue;
    const p = pct(l.percent);
    out.push({
      kind,
      label: kind === "session" ? "5-hour" : kind === "weekly" ? "Weekly" : `${model ?? "Model"} weekly`,
      scope: model,
      percent: p,
      resetsAt: toEpoch(l.resets_at),
      active: l.is_active === true,
      severity: severityOf(p, typeof l.severity === "string" ? l.severity : null),
    });
  }
  if (out.length) return out;
  // legacy fields: {utilization, resets_at}
  const win = (key: string, kind: UsageWindow["kind"], label: string, scope: string | null) => {
    const w = b[key] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    if (!w || typeof w !== "object") return;
    const p = pct(w.utilization);
    out.push({
      kind,
      label,
      scope,
      percent: p,
      resetsAt: toEpoch(w.resets_at),
      active: false,
      severity: severityOf(p),
    });
  };
  win("five_hour", "session", "5-hour", null);
  win("seven_day", "weekly", "Weekly", null);
  win("seven_day_opus", "weekly_model", "Opus weekly", "Opus");
  win("seven_day_sonnet", "weekly_model", "Sonnet weekly", "Sonnet");
  return out;
}

interface ClaudeCreds {
  accessToken: string;
  expiresAt: number | null;
  plan: string | null;
}

/** "max" + "default_claude_max_20x" -> "Max 20x"; "pro" -> "Pro". */
function planLabel(type: unknown, tier: unknown): string | null {
  if (typeof type !== "string" || !type) return null;
  const name = type[0].toUpperCase() + type.slice(1);
  const mult = typeof tier === "string" ? /_(\d+x)$/.exec(tier)?.[1] : undefined;
  return mult ? `${name} ${mult}` : name;
}

function readClaudeCreds(dir: string): ClaudeCreds | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8"));
    const o = raw?.claudeAiOauth;
    if (!o?.accessToken) return null;
    return {
      accessToken: String(o.accessToken),
      expiresAt: typeof o.expiresAt === "number" ? o.expiresAt : null,
      plan: planLabel(o.subscriptionType, o.rateLimitTier),
    };
  } catch {
    return null;
  }
}

let claudeVersion = "2.1.260";
/** The endpoint sorts callers by User-Agent; claim the CLI's own. */
function detectClaudeVersion() {
  execFile("claude", ["--version"], { timeout: 5000 }, (err, stdout) => {
    const m = !err && /(\d+\.\d+\.\d+)/.exec(stdout);
    if (m) claudeVersion = m[1];
  });
}

async function fetchClaude(
  acc: accounts.Account,
  fetchFn: Fetch,
  now: number
): Promise<Pick<UsageAccount, "windows" | "error" | "plan" | "fetchedAt">> {
  const dir = acc.configDir ?? accounts.defaultConfigDir();
  const creds = readClaudeCreds(dir);
  if (!creds) return { windows: [], error: "not signed in", plan: acc.plan, fetchedAt: null };
  const plan = acc.plan ?? creds.plan;
  if (creds.expiresAt !== null && creds.expiresAt <= now) {
    return {
      windows: [],
      plan,
      fetchedAt: null,
      error: "token expired — open a claude terminal on this account to renew it",
    };
  }
  const res = await fetchFn("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": `claude-code/${claudeVersion}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    return { windows: [], plan, fetchedAt: null, error: `anthropic answered ${res.status}` };
  }
  return { windows: parseClaudeUsage(await res.json()), plan, fetchedAt: now, error: null };
}

// --- Codex ---------------------------------------------------------------

export const codexHome = () => process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");

interface CodexCreds {
  accessToken: string;
  accountId: string | null;
  email: string | null;
  plan: string | null;
  /** Epoch ms from the access token's `exp` claim, when it has one. */
  expiresAt: number | null;
}

const jwtPayload = (token: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

/** ~/.codex/auth.json as written by `codex login` (ChatGPT mode). The id
 *  token is a JWT whose payload carries the address and plan; decoded here
 *  without verification — it is a label, not an authorization. */
function readCodexCreds(): CodexCreds | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(codexHome(), "auth.json"), "utf8"));
    const t = raw?.tokens ?? raw;
    if (!t?.access_token) return null;
    const id = jwtPayload(String(t.id_token ?? t.access_token)) ?? {};
    const auth = id["https://api.openai.com/auth"] as { chatgpt_plan_type?: unknown } | undefined;
    const exp = jwtPayload(String(t.access_token))?.exp;
    return {
      accessToken: String(t.access_token),
      accountId: typeof t.account_id === "string" ? t.account_id : null,
      email: typeof id.email === "string" ? id.email : null,
      plan: typeof auth?.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : null,
      expiresAt: typeof exp === "number" ? exp * 1000 : null,
    };
  } catch {
    return null;
  }
}

/** Codex's rate-limit payload, tolerant of the spellings seen in the wild:
 *  `rate_limit.{primary_window,secondary_window}` (backend) and
 *  `rate_limits.{primary,secondary}` (what the CLI logs). A window carries
 *  `used_percent`, its length as `limit_window_seconds` (backend, since
 *  2026-09) or `window_minutes` (CLI log), and its reset as
 *  `reset_after_seconds`/`resets_in_seconds` or `reset_at`/`resets_at`.
 *
 *  The length is what names the window, never its position: on a Pro plan
 *  the *primary* window is the weekly one and there is no secondary, so
 *  trusting the order labels a week "5-hour". */
/** A window's length in minutes, whichever spelling carries it. */
const windowMinutes = (w: Record<string, unknown>): number | null => {
  if (typeof w.window_minutes === "number" && Number.isFinite(w.window_minutes)) return w.window_minutes;
  for (const k of ["limit_window_seconds", "window_seconds"]) {
    const v = w[k];
    if (typeof v === "number" && Number.isFinite(v)) return v / 60;
  }
  return null;
};

/** Name the window after its actual length, so an unusual one is not
 *  mislabelled as the familiar 5-hour / 7-day pair. */
const codexLabel = (kind: UsageWindow["kind"], minutes: number | null): string => {
  if (minutes === null) return kind === "session" ? "5-hour" : "Weekly";
  if (kind === "session") return `${Math.max(1, Math.round(minutes / 60))}-hour`;
  const days = Math.round(minutes / 1440);
  return days === 7 ? "Weekly" : `${Math.max(1, days)}-day`;
};

export function parseCodexUsage(body: unknown, now: number): UsageWindow[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const rl = (b.rate_limit ?? b.rate_limits ?? b) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const w = rl[k];
      if (w && typeof w === "object") return w as Record<string, unknown>;
    }
    return null;
  };
  const out: UsageWindow[] = [];
  const add = (w: Record<string, unknown> | null, fallback: UsageWindow["kind"]) => {
    if (!w) return;
    const minutes = windowMinutes(w);
    // the 5-hour window is reported as 299 or 300 minutes; anything longer is the week
    const kind: UsageWindow["kind"] = minutes === null ? fallback : minutes <= 360 ? "session" : "weekly";
    const p = pct(w.used_percent ?? w.used_percentage ?? w.utilization);
    const resetsIn = w.reset_after_seconds ?? w.resets_in_seconds;
    const resetsAt =
      typeof resetsIn === "number" ? now + resetsIn * 1000 : toEpoch(w.resets_at ?? w.reset_at);
    out.push({
      kind,
      label: codexLabel(kind, minutes),
      scope: null,
      percent: p,
      resetsAt,
      active: false,
      severity: severityOf(p),
    });
  };
  add(pick("primary_window", "primary"), "session");
  add(pick("secondary_window", "secondary"), "weekly");
  return out;
}

async function fetchCodex(
  fetchFn: Fetch,
  now: number
): Promise<UsageAccount> {
  const base: UsageAccount = {
    provider: "codex",
    id: "codex",
    label: "Codex",
    email: null,
    plan: null,
    loggedIn: false,
    fetchedAt: null,
    error: null,
    windows: [],
  };
  const creds = readCodexCreds();
  if (!creds) {
    return { ...base, error: `not signed in — run \`codex login\` on this server (${codexHome()})` };
  }
  base.loggedIn = true;
  base.email = creds.email;
  base.plan = creds.plan;
  if (creds.expiresAt !== null && creds.expiresAt <= now) {
    return { ...base, error: "token expired — open a codex terminal to renew it" };
  }
  const res = await fetchFn("https://chatgpt.com/backend-api/wham/usage", {
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      ...(creds.accountId ? { "chatgpt-account-id": creds.accountId } : {}),
      originator: "codex_cli_rs",
      "User-Agent": "codex_cli_rs",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return { ...base, error: `openai answered ${res.status}` };
  return { ...base, windows: parseCodexUsage(await res.json(), now), fetchedAt: now };
}

// --- Antigravity (Google AI plan) ----------------------------------------

const execFileP = (file: string, args: string[], timeout: number) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout)
    )
  );

/** `agy usage --json`: model groups that each share a 5-hour and a weekly
 *  limit, reported as the fraction REMAINING. Rendered as used percent. */
export function parseAntigravityUsage(body: unknown): UsageWindow[] {
  const out: UsageWindow[] = [];
  const groups = (body as { command?: { data?: { groups?: unknown } } })?.command?.data?.groups;
  if (!Array.isArray(groups)) return out;
  for (const g of groups) {
    const name = String(g?.name ?? "").replace(/ models?$/i, "").replace(/ and /g, " & ");
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const left = typeof b?.remaining_fraction === "number" ? b.remaining_fraction : null;
      if (left === null || (b.window !== "5h" && b.window !== "weekly")) continue;
      const p = Math.min(100, Math.max(0, Math.round((1 - left) * 100)));
      const kind: UsageWindow["kind"] = b.window === "5h" ? "session" : "weekly";
      out.push({
        kind,
        label: `${name} ${kind === "session" ? "5-hour" : "weekly"}`,
        scope: name,
        percent: p,
        resetsAt: b.reset_time ? toEpoch(b.reset_time) : null,
        active: false,
        severity: severityOf(p),
      });
    }
  }
  // per group: the 5-hour window first, as in the other cards
  return out.sort((x, y) => (x.scope ?? "").localeCompare(y.scope ?? "") || (x.kind === "session" ? -1 : 1) - (y.kind === "session" ? -1 : 1));
}

const ANTIGRAVITY_BASE: UsageAccount = {
  provider: "antigravity",
  id: "antigravity",
  label: "Antigravity",
  email: null,
  plan: process.env.AGORA_ANTIGRAVITY_PLAN ?? "Google AI Pro",
  loggedIn: false,
  fetchedAt: null,
  error: null,
  windows: [],
};

async function fetchAntigravity(now: number): Promise<UsageAccount | null> {
  // not installed: no card at all
  if (!fs.existsSync(path.join(os.homedir(), ".local", "bin", "agy"))) return null;
  let raw: string;
  try {
    raw = await execFileP(path.join(os.homedir(), ".local", "bin", "agy"), ["usage", "--json"], 30_000);
  } catch (err) {
    return { ...ANTIGRAVITY_BASE, error: `agy usage failed: ${String((err as Error).message).split("\n")[0]}` };
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ...ANTIGRAVITY_BASE, error: "not signed in — run `agy login` on this server" };
  }
  const windows = parseAntigravityUsage(body);
  if (!windows.length) return { ...ANTIGRAVITY_BASE, error: "not signed in — run `agy login` on this server" };
  return { ...ANTIGRAVITY_BASE, loggedIn: true, windows, fetchedAt: now };
}

// --- the poller ----------------------------------------------------------

const cache = new Map<string, UsageAccount>();
let polledAt: number | null = null;
let inflight: Promise<UsageSnapshot> | null = null;
let timer: NodeJS.Timeout | null = null;
let fetchImpl: Fetch = (...args) => fetch(...args);

/** Tests swap the network out; production leaves this alone. */
export function setFetch(fn: Fetch) {
  fetchImpl = fn;
}

const keyOf = (provider: string, id: string) => `${provider}:${id}`;

export function snapshot(): UsageSnapshot {
  // account order follows the account list, codex last
  const list = accounts.list();
  const out: UsageAccount[] = [];
  for (const a of list) {
    const cached = cache.get(keyOf("claude", a.id));
    out.push(
      cached ?? {
        provider: "claude",
        id: a.id,
        label: a.label,
        email: a.email,
        plan: a.plan,
        loggedIn: a.loggedIn,
        fetchedAt: null,
        error: a.loggedIn ? null : "not signed in",
        windows: [],
      }
    );
  }
  const codex = cache.get(keyOf("codex", "codex"));
  if (codex) out.push(codex);
  const agy = cache.get(keyOf("antigravity", "antigravity"));
  if (agy) out.push(agy);
  return { accounts: out, polledAt };
}

/** Read every account once. Concurrent callers share one round. */
export function poll(now = Date.now()): Promise<UsageSnapshot> {
  if (inflight) return inflight;
  inflight = (async () => {
    const list = accounts.list();
    await Promise.all([
      ...list.map(async (a) => {
        const base: UsageAccount = {
          provider: "claude",
          id: a.id,
          label: a.label,
          email: a.email,
          plan: a.plan,
          loggedIn: a.loggedIn,
          fetchedAt: cache.get(keyOf("claude", a.id))?.fetchedAt ?? null,
          error: null,
          windows: cache.get(keyOf("claude", a.id))?.windows ?? [],
        };
        if (!a.loggedIn) {
          cache.set(keyOf("claude", a.id), { ...base, windows: [], error: "not signed in" });
          return;
        }
        try {
          const r = await fetchClaude(a, fetchImpl, now);
          // a failed read keeps the last good numbers, flagged with the error
          cache.set(
            keyOf("claude", a.id),
            r.error ? { ...base, plan: r.plan, error: r.error } : { ...base, ...r }
          );
        } catch (err) {
          cache.set(keyOf("claude", a.id), { ...base, error: String((err as Error).message ?? err) });
        }
      }),
      (async () => {
        const prev = cache.get(keyOf("codex", "codex"));
        try {
          const r = await fetchCodex(fetchImpl, now);
          cache.set(
            keyOf("codex", "codex"),
            r.error && prev ? { ...prev, ...r, windows: prev.windows, fetchedAt: prev.fetchedAt } : r
          );
        } catch (err) {
          cache.set(keyOf("codex", "codex"), {
            ...(prev ?? {
              provider: "codex",
              id: "codex",
              label: "Codex",
              email: null,
              plan: null,
              loggedIn: true,
              fetchedAt: null,
              windows: [],
            }),
            error: String((err as Error).message ?? err),
          });
        }
      })(),
      (async () => {
        const prev = cache.get(keyOf("antigravity", "antigravity"));
        const r = await fetchAntigravity(now).catch(() => null);
        if (!r) {
          cache.delete(keyOf("antigravity", "antigravity"));
          return;
        }
        cache.set(
          keyOf("antigravity", "antigravity"),
          r.error && prev ? { ...prev, error: r.error } : r
        );
      })(),
    ]);
    // drop accounts that were deleted since the last round
    const live = new Set([
      ...list.map((a) => keyOf("claude", a.id)),
      keyOf("codex", "codex"),
      keyOf("antigravity", "antigravity"),
    ]);
    for (const k of cache.keys()) if (!live.has(k)) cache.delete(k);
    polledAt = now;
    const snap = snapshot();
    broadcast({ type: "usage", ...snap }, { hostOnly: true });
    return snap;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** A user-initiated refresh: honoured at most once per cooldown. */
export async function refresh(now = Date.now()): Promise<UsageSnapshot> {
  if (polledAt !== null && now - polledAt < REFRESH_COOLDOWN_MS) return snapshot();
  return poll(now);
}

/** First read a few seconds after boot (tokens may still be settling on a
 *  fresh deploy), then on the safe cadence. */
export function start(initialDelayMs = 5_000) {
  if (timer) return;
  detectClaudeVersion();
  timer = setTimeout(() => {
    poll().catch(() => {});
    timer = setInterval(() => poll().catch(() => {}), POLL_INTERVAL_MS);
  }, initialDelayMs);
  timer.unref?.();
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}
