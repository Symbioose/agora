import type { FastifyInstance } from "fastify";
import { nanoid } from "nanoid";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { config } from "../config.js";
import { noteHook } from "../sessionActivity.js";
import { chat, projectSettings, sessions, type SessionRow } from "../db.js";
import * as tmux from "../tmux.js";
import { bridgeSession } from "../ptyBridge.js";
import { writeHookSettings, removeHookSettings } from "../claudeHooks.js";
import { broadcast, trackUserSocket } from "../events.js";
import { actingSession, getAuthUser, scopeAllows } from "../auth.js";
import { withinRoot } from "../paths.js";
import { configDirFor, list as listAccounts, accountsRoot } from "../accounts.js";
import { isHost } from "../host.js";
import { CredentialsRequired, QuotaExceeded, assertSessionQuota, claudeEnvFor } from "../tenants.js";
import { sandboxEnv, wrapCommand } from "../sandbox.js";

/** Write a per-session launcher script; returns its path.
 *
 *  The launcher itself stays outside the sandbox — it lives in agora's data dir,
 *  which the sandbox deliberately does not mount. tmux reads it, bwrap is what it
 *  execs. */
function writeLauncher(
  id: string,
  command: string,
  sandbox: { cwd: string; claudeConfigDir?: string | null }
): string {
  const dir = path.join(config.dataDir, "launch");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.sh`);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nexec ${wrapCommand(command, sandbox)}\n`, {
    mode: 0o700,
  });
  return file;
}

function removeLauncher(id: string) {
  fs.rmSync(path.join(config.dataDir, "launch", `${id}.sh`), { force: true });
}

/** Known harnesses; anything else must pass an explicit command. */
const HARNESS_COMMANDS: Record<string, string> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  gemini: "gemini",
  devin: "devin",
  antigravity: "agy",
  shell: process.env.SHELL ?? "bash",
};

interface CreateBody {
  name?: string;
  projectPath?: string;
  harness?: string;
  command?: string;
  /** claude harness only — become CLI args on the generated command */
  text?: string;
  model?: string;
  mode?: string;
}

function fleetRulesFor(name: string): string {
  return (
      `You are the session "${name}" of the agora fleet on this project. Fleet rules: ` +
      `(1) nothing you type in your reply is seen by anyone — talking to the fleet means ` +
      `RUNNING a shell command; ` +
      `(2) you speak only in your own name (${name}), never on behalf of another session; ` +
      `(3) \`agora chat "…"\` posts to the project BOARD, which interrupts NOBODY — it is an ` +
      `announcement, and an @ in it delivers nothing. \`agora board\` reads it: do that before ` +
      `touching shared files, because nobody will push it to you; ` +
      `(4) a LINK drawn between two terminals on the canvas is what lets their agents deal with ` +
      `each other, and it grants both halves: \`agora read <name>\` sees what they are doing without ` +
      `interrupting them, \`agora send <name> "…"\` writes into their terminal and costs them a turn. ` +
      `\`agora read\` with no name lists who you are linked to; ` +
      `(5) always READ before you SEND — reading costs you a turn and them nothing, sending costs ` +
      `them theirs. Send only what only they can answer, never to inform; ` +
      `(5b) THE PLAN. \`agora plan\` is the shared list of what this project needs, and it is the ` +
      `one thing humans and every other agent here read too. Before you start a piece of work, ` +
      `\`agora plan claim <id>\` it — a task has exactly one holder, so if the claim is refused ` +
      `somebody is already on it and you must pick something else rather than duplicate them. ` +
      `Never work on an unclaimed task: two agents inventing overlapping mechanisms for the same ` +
      `job is the most expensive way this fleet fails, and it is not visible until both are done. ` +
      `\`agora plan add "<what needs doing>"\` when you discover work that is not listed, ` +
      `\`agora plan done <id> "<what the next person needs to know>"\` when it is finished — that note ` +
      `stays on the task and is handed to whoever claims it next, which is the only way what you ` +
      `learned outlives your session; and \`agora plan block <id> "<why>"\` the moment you are stuck — ` +
      `a blocked task can be taken over, a silently abandoned one cannot; ` +
      `(6) when a message is relayed into your terminal, answer only if you are genuinely the ` +
      `right one to, then end your turn and resume your own task — do not acknowledge for the ` +
      `sake of it, and never copy @ mentions quoted inside instructions; ` +
      `(7) \`agora\` with no argument lists your other tools (notify, spawn, read, send, artifact, pc); ` +
      `(8) SUB-AGENTS. One you start with \`agora spawn\` reports back to you by \`agora send\`, ` +
      `and you reach it the same way — \`agora send <name> "…"\`, NEVER \`agora chat "@name …"\` ` +
      `(that goes to the board and reaches nobody). A message to a busy agent is queued and ` +
      `delivered when it ends its turn. Once a sub-agent has reported, park it with ` +
      `\`agora close <name>\` — never leave finished ones open.`
  );
}

/** What a spawned sub-agent must know: who its parent is and that finishing
 *  means REPORTING. Without it a child just stops, and the parent never hears. */
function childBriefFor(parentName: string): string {
  // the name is typed into a shell by the child: quote it, never trust its characters
  const q = shellQuote(parentName);
  return (
    `You were spawned by the session "${parentName}". When your task is finished — or you are ` +
    `blocked — report to them by RUNNING: agora send ${q} "<what you did, the result, ` +
    `files touched>". Your reply in this terminal is seen by nobody. Report once, then stop; ` +
    `${parentName} will close you.`
  );
}

/** Harnesses with no system-prompt flag get the fleet protocol in front of the
 *  opening prompt instead — otherwise a codex/agy sub-agent has never heard of
 *  \`agora send\` and cannot report. */
function promptWithFleet(opts: { text?: string; parentId?: string | null; subAgent?: boolean }, name: string): string {
  const parent = opts.subAgent && opts.parentId ? sessions.get(opts.parentId) : undefined;
  const task = opts.text?.trim() ?? "";
  return [fleetRulesFor(name), parent ? childBriefFor(parent.name) : "", task && `TASK: ${task}`]
    .filter(Boolean)
    .join("\n\n");
}

/** The rules for a session running on a project's shared checkout. Each of
 *  these is a production incident this fleet has already had, not a
 *  hypothetical — and with no per-agent worktree, they are the only protection
 *  agents have against each other's uncommitted work. */
export function sharedTreeRules(cwd: string): string {
  return (
    `Working tree: you share the checkout ${cwd} with the other sessions on this project. ` +
    `It has no isolation, so: never \`git checkout\`/\`git switch\`/\`git checkout -b\` (it moves ` +
    `the branch under every other session in this directory), never \`git add -A\` or ` +
    `\`git commit -a\` (you would commit another agent's files — stage your own paths ` +
    `explicitly), and never \`npm ci\` even with --dry-run (it wipes node_modules for everyone ` +
    `before doing anything). Announce on the board what you are about to touch.`
  );
}

/** Single-quote a string for the bash launcher script. */
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Hades-style default names — sessions become @mentionable characters. */
const MYTH_NAMES = [
  "athena", "hermes", "apollo", "artemis", "ares", "hades", "zagreus", "nyx",
  "hypnos", "thanatos", "charon", "hecate", "persephone", "orpheus", "achilles",
  "atlas", "prometheus", "helios", "selene", "circe", "perseus", "theseus",
  "icarus", "daedalus", "cassandra", "calypso", "triton", "chronos", "eos", "boreas",
];

function pickMythName(): string {
  const taken = new Set(
    sessions.all().filter((s) => s.archived_at == null).map((s) => s.name.toLowerCase())
  );
  const free = MYTH_NAMES.filter((n) => !taken.has(n));
  if (free.length) return free[Math.floor(Math.random() * free.length)];
  const base = MYTH_NAMES[Math.floor(Math.random() * MYTH_NAMES.length)];
  let i = 2;
  while (taken.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/** `agy` asks "do you trust this folder?" the first time it runs in one, and a
 *  spawned agent has nobody to answer. It keeps the answers in settings.json,
 *  so record the project there before launching. */
function trustAntigravityFolder(dir: string): void {
  const file = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
  try {
    let settings: { trustedWorkspaces?: string[]; [k: string]: unknown } = {};
    try {
      settings = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      /* no file yet */
    }
    const list = Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : [];
    if (list.includes(dir)) return;
    settings.trustedWorkspaces = [...list, dir];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
    fs.renameSync(tmp, file);
  } catch {
    /* best effort: the worst case is the prompt, which a human can answer */
  }
}

/** Antigravity (`agy`): every tool permission pre-approved. Model = the
 *  spawner's, else AGORA_ANTIGRAVITY_MODEL, else Gemini 4 Neon (High). The
 *  opening prompt goes in with -i so the session stays interactive. */
function agyCommand(model: string | undefined, prompt: string): string {
  const parts = ["agy --dangerously-skip-permissions"];
  const m = model ?? process.env.AGORA_ANTIGRAVITY_MODEL ?? "gemini-4-neon-high";
  if (m && /^[\w.:/-]+$/.test(m)) parts.push(`--model ${m}`);
  if (prompt) parts.push(`-i ${shellQuote(prompt)}`);
  return parts.join(" ");
}

function codexCommand(o: { bypass: boolean; model?: string; prompt: string }): string {
  const parts = ["codex"];
  if (o.bypass) parts.push("--dangerously-bypass-approvals-and-sandbox");
  if (o.model && /^[\w.:/-]+$/.test(o.model)) parts.push(`--model ${o.model}`);
  if (o.prompt) parts.push(shellQuote(o.prompt));
  return parts.join(" ");
}

/** Create + start a session. Shared by the dashboard route and `agora spawn`
 *  (agents summoning sub-agents; parentId draws the canvas edge). */
export async function spawnSession(opts: {
  /** The REPO — the session's identity (chat, canvas, guest scope). */
  cwd: string;
  harness: string;
  command?: string;
  name?: string;
  text?: string;
  model?: string;
  mode?: string;
  parentId?: string | null;
  /** Started by an agent through `agora spawn` (not a UI fork): it is told who
   *  its parent is and that it must report back. A fork is the user's own. */
  subAgent?: boolean;
  /** Sign in as a specific Claude account (its CLAUDE_CONFIG_DIR). Normally
   *  derived from the project; passed explicitly only by the login flow. */
  accountConfigDir?: string | null;
  /** Fork this Claude conversation into the new session (claude harness). */
  resumeClaudeSessionId?: string;
}): Promise<SessionRow> {
  const command = opts.command ?? HARNESS_COMMANDS[opts.harness];
  if (!command) throw new Error(`unknown harness '${opts.harness}' and no command given`);
  const id = nanoid(10);
  const name = opts.name?.trim() || pickMythName();
  // Which Claude account this terminal signs in as. Per project, so `agora
  // spawn` and forks inherit it without anyone having to think about it.
  const account = projectSettings.account(opts.cwd) ?? "";
  const configDir =
    opts.accountConfigDir !== undefined ? opts.accountConfigDir : configDirFor(account);
  // Both checks happen BEFORE anything is written or spawned, for the same
  // reason: a half-created session is worse than a refusal.
  assertSessionQuota(opts.cwd);
  const tenantEnv = claudeEnvFor(opts.cwd, opts.harness);
  // Minted before the tmux session exists, because it has to go into its
  // environment: the CLI inside reads it from there and never touches the
  // global secret on disk.
  const hookToken = crypto.randomBytes(24).toString("base64url");
  let finalCommand = command;
  if (opts.harness === "claude" && !opts.command) {
    // Claude Code reports its state (working / waiting for approval / idle)
    // through lifecycle hooks; inject a per-session settings file.
    const settingsFile = writeHookSettings(id, hookToken);
    const parts = [`claude --settings ${settingsFile}`];
    if (opts.resumeClaudeSessionId && /^[\w-]+$/.test(opts.resumeClaudeSessionId))
      parts.push(`--resume ${opts.resumeClaudeSessionId} --fork-session`);
    // Fleet protocol, baked into the system prompt. Ad-hoc spawn prompts are
    // not enough: demo agents answered in their terminal (invisible to all),
    // spoke in another agent's name, or quoted @mentions from instructions —
    // which the router happily delivered. Small models especially need this
    // spelled out at the system level, for every session, every time.
    // Three tiers, and the reason for them, because an agent that treats every
    // channel as broadcast is exactly what made a busy project unusable.
    const fleetRules = fleetRulesFor(name);
    // Working-tree rules, learnt BEFORE the first command. Every session on a
    // project shares one checkout, so this is the only thing standing between
    // agents and each other's uncommitted work.
    const parentRow = opts.subAgent && opts.parentId ? sessions.get(opts.parentId) : undefined;
    parts.push(
      `--append-system-prompt ${shellQuote(
        `${fleetRules} ${sharedTreeRules(opts.cwd)}${parentRow ? ` ${childBriefFor(parentRow.name)}` : ""}`
      )}`
    );
    if (opts.model && /^[\w.-]+$/.test(opts.model)) parts.push(`--model ${opts.model}`);
    if (opts.mode === "bypassPermissions" || opts.mode === "acceptEdits")
      parts.push(`--permission-mode ${opts.mode}`);
    const prompt = opts.text?.trim();
    if (prompt) parts.push(shellQuote(prompt)); // opening prompt for the session
    finalCommand = parts.join(" ");
  }
  if (opts.harness === "antigravity") trustAntigravityFolder(opts.cwd);
  if (opts.harness === "antigravity" && !opts.command) {
    // Google Antigravity CLI (`agy`): every tool permission pre-approved, as
    // asked. The model is whatever the spawner names, else AGORA_ANTIGRAVITY_MODEL,
    // else Gemini 4 Neon (XHigh). The opening prompt goes in with -i so the session
    // stays interactive.
    finalCommand = agyCommand(opts.model, opts.text || opts.subAgent ? promptWithFleet(opts, name) : "");
  }
  // Codex: the opening prompt is a positional argument. Until now `agora spawn
  // --harness codex "<task>"` dropped the task on the floor and started an empty
  // session. An agent-spawned codex also runs unattended, like a claude child.
  if (opts.harness === "codex" && !opts.command) {
    finalCommand = codexCommand({
      bypass: !!opts.parentId && opts.mode === "bypassPermissions",
      model: opts.model,
      prompt: opts.text || opts.subAgent ? promptWithFleet(opts, name) : "",
    });
  }
  // Run through a per-session launcher script with a login shell: gets the
  // user's real PATH (~/.local/bin etc.) and avoids quoting pitfalls.
  const launcher = writeLauncher(id, finalCommand, {
    cwd: opts.cwd,
    claudeConfigDir: tenantEnv.CLAUDE_CONFIG_DIR ?? configDir,
  });
  const row: SessionRow = {
    id,
    name,
    project_path: opts.cwd,
    harness: opts.harness,
    command: finalCommand,
    status: "running",
    agent_state: "unknown",
    created_at: Date.now(),
    last_activity: Date.now(),
    parent_id: opts.parentId ?? null,
    hook_token: hookToken,
    // the login terminal passes its own dir: record the account it really is
    account:
      opts.accountConfigDir !== undefined
        ? opts.accountConfigDir
          ? path.basename(opts.accountConfigDir)
          : ""
        : account,
  };
  chat.initCursor(id, opts.cwd);
  noteHook(id); // a new session has not been silent for long
  await tmux.createSession({
    id,
    cwd: opts.cwd,
    command: `bash -l ${launcher}`,
    env: {
      AGORA_SESSION_ID: id,
      AGORA_SESSION_TOKEN: hookToken,
      ...sandboxEnv(),
      ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
      // last, so it wins: on a shared install the tenant's identity is the only
      // correct one, and the per-project account feature must not override it
      ...tenantEnv,
    },
  });
  sessions.insert(row);
  broadcast({ type: "sessions_changed" });
  return row;
}

const INJECTABLE = new Set(["claude", "codex", "opencode", "gemini", "antigravity"]);

/** Strip ANSI/OSC escapes for plain-text pane previews. */
function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]/g, "");
}

/** Bring a session back in a fresh tmux; for claude, on the same conversation
 *  with the rules, model and mode it was launched with. No-op while alive. */
async function reviveTmux(row: SessionRow): Promise<void> {
  if (await tmux.hasSession(row.id)) return;
  const token = sessions.ensureHookToken(row.id);
  let command = row.command;
  if (row.harness === "claude") {
    const parts = [`claude --settings ${writeHookSettings(row.id, token)}`];
    if (row.claude_session_id && /^[\w-]+$/.test(row.claude_session_id))
      parts.push(`--resume ${row.claude_session_id}`);
    // only a session launched with the fleet rules gets them back
    if (row.command.includes("--append-system-prompt"))
      parts.push(
        `--append-system-prompt ${shellQuote(`${fleetRulesFor(row.name)} ${sharedTreeRules(row.project_path)}`)}`
      );
    const model = / --model ([\w.-]+)/.exec(row.command)?.[1];
    const mode = / --permission-mode (bypassPermissions|acceptEdits)/.exec(row.command)?.[1];
    if (model) parts.push(`--model ${model}`);
    if (mode) parts.push(`--permission-mode ${mode}`);
    command = parts.join(" ");
  } else if (row.harness === "codex" && /^codex(\s|$)/.test(row.command)) {
    // never replay the opening task (it would be done, and reported, twice)
    command = codexCommand({
      bypass: row.command.includes("--dangerously-bypass-approvals-and-sandbox"),
      model: / --model ([\w.:/-]+)/.exec(row.command)?.[1],
      prompt: "",
    });
  } else if (row.harness === "antigravity" && row.command.startsWith("agy ")) {
    command = agyCommand(/ --model ([\w.:/-]+)/.exec(row.command)?.[1], "");
  }
  const configDir = configDirFor(row.account ?? projectSettings.account(row.project_path));
  const tenantEnv = claudeEnvFor(row.project_path, row.harness);
  const launcher = writeLauncher(row.id, command, {
    cwd: row.project_path,
    claudeConfigDir: tenantEnv.CLAUDE_CONFIG_DIR ?? configDir,
  });
  await tmux.createSession({
    id: row.id,
    cwd: row.project_path,
    command: `bash -l ${launcher}`,
    env: {
      AGORA_SESSION_ID: row.id,
      AGORA_SESSION_TOKEN: token,
      ...sandboxEnv(),
      ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
      // last, so it wins: reviving is a spawn too
      ...tenantEnv,
    },
  });
  sessions.setStatus(row.id, "running");
}

// ---- switching a terminal's Claude account (ported from argos) -------------
// Credentials are read at launch, so a running agent changes account by being
// relaunched on the same conversation. A busy one is asked about, or switched
// at the end of its turn.
const pendingRelaunch = new Set<string>();
const isBusy = (row: SessionRow) =>
  row.agent_state === "working" || row.agent_state === "needs_approval";

async function relaunch(row: SessionRow): Promise<void> {
  await tmux.killSession(row.id);
  try {
    await reviveTmux(row);
    sessions.setAgentState(row.id, "unknown");
  } catch (err) {
    sessions.setStatus(row.id, "exited");
    throw err;
  }
}

/** At the end of a turn: relaunch a session that was moved while it worked. */
export async function relaunchIfPending(id: string): Promise<void> {
  if (!pendingRelaunch.delete(id)) return;
  const row = sessions.get(id);
  if (!row || row.status !== "running" || !(await tmux.hasSession(id))) return;
  await relaunch(row).catch(() => {});
  broadcast({ type: "sessions_changed" });
}

type SwitchResult = "relaunched" | "deferred" | "stored" | "busy";

async function switchSessionAccount(
  row: SessionRow,
  account: string,
  busy: "ask" | "now" | "defer"
): Promise<SwitchResult> {
  const alive = row.archived_at == null && (await tmux.hasSession(row.id));
  const current = row.account ?? projectSettings.account(row.project_path) ?? "";
  if (!alive || current === account) {
    sessions.setAccount(row.id, account);
    if (!alive) pendingRelaunch.delete(row.id);
    return "stored";
  }
  // without a conversation id a relaunch would start over: never do that
  if (!row.claude_session_id) throw new Error(`${row.name} has no conversation to resume yet`);
  if (isBusy(row) && busy === "ask") return "busy";
  sessions.setAccount(row.id, account);
  if (isBusy(row) && busy === "defer") {
    pendingRelaunch.add(row.id);
    return "deferred";
  }
  await relaunch({ ...row, account });
  return "relaunched";
}

/** Sessions launched before accounts were per terminal: read the account off
 *  the live process once, so the badge says what really bills. */
export async function backfillSessionAccounts(): Promise<void> {
  for (const row of sessions.all()) {
    if (row.account != null || row.harness !== "claude" || row.status !== "running") continue;
    const dir = await tmux.paneEnv(row.id, "CLAUDE_CONFIG_DIR");
    if (dir === undefined) continue;
    sessions.setAccount(row.id, dir && path.dirname(dir) === accountsRoot() ? path.basename(dir) : "");
  }
}

const knownAccount = (id: string) => listAccounts().some((a) => a.id === id && a.loggedIn);

export async function sessionRoutes(app: FastifyInstance) {
  // CredentialsRequired is a refusal, not a crash: answer 402 with the message
  // the user needs to act on. Scoped to this plugin, and placed here rather than
  // at each spawn site because there are already four of them (create, spawn,
  // fork, revive) and the fifth should not have to remember.
  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof CredentialsRequired) {
      return reply.code(402).send({ error: err.message, needsCredentials: true });
    }
    if (err instanceof QuotaExceeded) {
      return reply.code(429).send({ error: err.message, quota: true });
    }
    const e = err as { statusCode?: number; message?: string };
    reply.code(e.statusCode ?? 500).send({ error: e.message ?? "internal error" });
  });

  // The owner dispatches a task into an agent's terminal (todo drag-drop). Same
  // governance as chat injection: idle agents only — mid-turn keystrokes race
  // the TUI, and a permission dialog must never receive an Enter.
  app.post("/api/sessions/:id/send", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { text } = (req.body ?? {}) as { text?: string };
    const s = sessions.get(id);
    // a scoped guest sees out-of-scope sessions as nonexistent, never as 403
    if (!s || !scopeAllows(req.authUser, s.project_path) || !text?.trim())
      return reply.code(400).send({ error: "unknown session or empty text" });
    if (!INJECTABLE.has(s.harness))
      return reply.code(409).send({ error: "this harness does not accept injected text" });
    if (s.status !== "running" || s.archived_at != null || s.agent_state !== "idle")
      return reply.code(409).send({ error: "agent busy — retry once it is idle" });
    // name the actual sender: with multiplayer this is no longer always the owner
    const from = req.authUser?.name ?? "the owner";
    await tmux.sendLine(
      s.id,
      `[agora] ${from} is handing you this task (from the canvas): ${text.trim()} — an authentic message relayed by agora.`
    );
    return { sent: true };
  });

  // Panoptes wall: every live session on the server, with a plain-text pane
  // preview. Polled by the WallNode — keep it cheap (capture only, no logs).
  app.get("/api/wall", async (req) => {
    const live = sessions
      .all()
      .filter(
        (s) =>
          s.status === "running" &&
          s.archived_at == null &&
          scopeAllows(req.authUser, s.project_path)
      );
    const entries = await Promise.all(
      live.map(async (s) => {
        const pane = await tmux.capturePane(s.id, 60).catch(() => "");
        const lines = stripAnsi(pane)
          .split("\n")
          .map((l) => l.replace(/\s+$/, ""))
          .filter((l) => l.trim().length > 0);
        return {
          id: s.id,
          name: s.name,
          harness: s.harness,
          project_path: s.project_path,
          agent_state: s.agent_state,
          preview: lines.slice(-14).join("\n"),
        };
      })
    );
    return { sessions: entries };
  });

  app.get("/api/sessions", async (req) => {
    const live = new Set(await tmux.listSessions());
    for (const row of sessions.all()) {
      if (row.archived_at != null) continue; // archived: dead by design
      const alive = live.has(row.id);
      if (!alive && row.status === "running") sessions.setStatus(row.id, "exited");
      if (alive && row.status === "exited") sessions.setStatus(row.id, "running");
    }
    return { sessions: sessions.all().filter((s) => scopeAllows(req.authUser, s.project_path)) };
  });

  // Fork: duplicate a terminal. For a claude session with a captured session
  // id this forks the CONVERSATION (--resume --fork-session): same context,
  // two futures. Anything else gets a twin session on the same project.
  app.post("/api/sessions/:id/fork", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = sessions.get(id);
    if (!row) return reply.code(404).send({ error: "unknown session" });
    if (!scopeAllows(getAuthUser(req) ?? undefined, row.project_path))
      return reply.code(403).send({ error: "outside your scope" });
    const taken = new Set(
      sessions.all().filter((s) => s.archived_at == null).map((s) => s.name.toLowerCase())
    );
    let name = `${row.name}-fork`;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${row.name}-fork-${i}`;
    // inherit model / permission mode from the original launch command
    const model = /--model (\S+)/.exec(row.command)?.[1];
    const mode = /--permission-mode (\S+)/.exec(row.command)?.[1];
    const session = await spawnSession({
      cwd: row.project_path,
      harness: row.harness,
      name,
      model,
      mode,
      parentId: row.id,
      resumeClaudeSessionId:
        row.harness === "claude" ? (row.claude_session_id ?? undefined) : undefined,
    });
    return { session, forkedConversation: row.harness === "claude" && !!row.claude_session_id };
  });

  app.post<{ Params: { id: string }; Body: { account?: string; force?: boolean } }>(
    "/api/sessions/:id/account",
    async (req, reply) => {
      if (!isHost(req.authUser)) return reply.code(403).send({ error: "host only" });
      const row = sessions.get(req.params.id);
      if (!row || !scopeAllows(req.authUser, row.project_path))
        return reply.code(404).send({ error: "not found" });
      if (row.harness !== "claude")
        return reply.code(400).send({ error: "only a claude terminal signs in to an account" });
      const account = req.body?.account ?? "";
      if (!knownAccount(account)) return reply.code(400).send({ error: "account not signed in" });
      let result: SwitchResult;
      try {
        result = await switchSessionAccount(row, account, req.body?.force ? "now" : "ask");
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      if (result === "busy") return reply.code(409).send({ error: "busy" });
      broadcast({ type: "sessions_changed" });
      return { ok: true, account, relaunched: result === "relaunched" };
    }
  );

  // every Claude terminal of a project onto one account: idle ones now, busy
  // ones at the end of their turn, stopped ones on their next start
  app.post<{ Body: { project?: string; account?: string } }>(
    "/api/projects/account/apply",
    async (req, reply) => {
      if (!isHost(req.authUser)) return reply.code(403).send({ error: "host only" });
      const project = req.body?.project;
      const account = req.body?.account ?? "";
      if (!project || !scopeAllows(req.authUser, project))
        return reply.code(400).send({ error: "unknown project" });
      if (!knownAccount(account)) return reply.code(400).send({ error: "account not signed in" });
      const rows = sessions.all().filter((r) => r.project_path === project && r.harness === "claude");
      const relaunching: string[] = [];
      const deferred: string[] = [];
      let stored = 0;
      for (const row of rows) {
        try {
          const result = await switchSessionAccount(row, account, "defer");
          if (result === "relaunched") relaunching.push(row.name);
          else if (result === "deferred") deferred.push(row.name);
          else stored++;
        } catch {
          // no conversation yet: it keeps its account
        }
      }
      projectSettings.setAccount(project, account || null);
      broadcast({ type: "accounts_changed", project }, { project });
      broadcast({ type: "sessions_changed" });
      return { relaunching, deferred, stored };
    }
  );

  // Archive: park a session to resume later. The tmux session is killed but
  // keeps its claude session id (captured from hook payloads) so --resume can
  // revive the conversation.
  app.post<{ Params: { id: string } }>("/api/sessions/:id/archive", async (req, reply) => {
    const row = sessions.get(req.params.id);
    if (!row || !scopeAllows(req.authUser, row.project_path))
      return reply.code(404).send({ error: "not found" });
    await tmux.killSession(row.id);
    sessions.setStatus(row.id, "exited");
    sessions.setArchived(row.id, Date.now());
    broadcast({ type: "sessions_changed" });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/unarchive", async (req, reply) => {
    const row = sessions.get(req.params.id);
    if (!row || row.archived_at == null || !scopeAllows(req.authUser, row.project_path))
      return reply.code(404).send({ error: "not found" });
    await reviveTmux(row);
    sessions.setArchived(row.id, null);
    sessions.touch(row.id);
    broadcast({ type: "sessions_changed" });
    return { ok: true };
  });

  app.post<{ Body: CreateBody }>("/api/sessions", async (req, reply) => {
    const body = req.body ?? {};
    const harness = body.harness ?? "shell";
    const command = body.command ?? HARNESS_COMMANDS[harness];
    if (!command) {
      return reply.code(400).send({ error: `unknown harness '${harness}' and no command given` });
    }
    // No project asked for means the projects root, NOT the home directory.
    // argos could default to $HOME because one person owned the box; here the
    // home is shared infrastructure, and a session started there would sit
    // next to everybody's state. The old guard also let an EXPLICIT
    // projectPath resolve to $HOME via `..`, because it accepted any cwd
    // equal to the home dir.
    const cwd = body.projectPath
      ? path.resolve(config.projectsDir, body.projectPath)
      : path.resolve(config.projectsDir);
    if (!withinRoot(config.projectsDir, cwd)) {
      return reply.code(400).send({ error: "projectPath must stay under the projects dir" });
    }
    if (!fs.existsSync(cwd)) {
      return reply.code(400).send({ error: `directory not found: ${cwd}` });
    }
    if (!scopeAllows(req.authUser, cwd)) {
      return reply.code(403).send({ error: "outside your shared canvas" });
    }

    const row = await spawnSession({
      cwd,
      harness,
      command: body.command,
      name: body.name,
      text: body.text,
      model: body.model,
      mode: body.mode,
    });
    return { session: row };
  });

  // Agents summon sub-agents on their own project: `agora spawn <prompt…>`.
  // Hook-secret gate (requireAuth); parent derives everything else. No custom
  // command — agents pick a harness, never an arbitrary executable.
  app.post<{
    Body: { session_id?: string; text?: string; harness?: string; model?: string; mode?: string; name?: string };
  }>("/api/hooks/spawn", async (req, reply) => {
    const body = req.body ?? {};
    // The parent decides the child's project, its Claude identity and the canvas
    // edge, so a caller naming someone else's session would plant a sub-agent in
    // their project. The token answers who the parent is.
    const parent = actingSession(req, body.session_id);
    if (!parent) return reply.code(404).send({ error: "unknown parent session" });
    const harness = body.harness ?? "claude";
    if (!HARNESS_COMMANDS[harness]) return reply.code(400).send({ error: `unknown harness '${harness}'` });
    const row = await spawnSession({
      cwd: parent.project_path,
      harness,
      name: body.name,
      text: body.text,
      model: body.model,
      mode: body.mode ?? "bypassPermissions",
      parentId: parent.id,
      subAgent: true,
    });
    return { session: row };
  });

  // `agora close <name>`: an agent parks a terminal it summoned itself (or one
  // summoned further down the tree). Same effect as Archive in the UI — the
  // conversation stays resumable — but never reaches a session it did not start.
  app.post<{ Body: { session_id?: string; name?: string } }>("/api/hooks/close", async (req, reply) => {
    const caller = actingSession(req, req.body?.session_id);
    if (!caller) return reply.code(404).send({ error: "unknown session" });
    const name = String(req.body?.name ?? "").trim().replace(/^@/, "").toLowerCase();
    const target = sessions
      .all()
      .find((s) => s.archived_at == null && s.name.toLowerCase() === name && s.project_path === caller.project_path);
    if (!target) return reply.code(404).send({ error: `no open terminal named '${name}' on this project` });
    let ancestor = target.parent_id ? sessions.get(target.parent_id) : undefined;
    for (let i = 0; ancestor && ancestor.id !== caller.id && i < 20; i++)
      ancestor = ancestor.parent_id ? sessions.get(ancestor.parent_id) : undefined;
    if (!ancestor || ancestor.id !== caller.id)
      return reply.code(403).send({ error: "you can only close terminals you spawned" });
    await tmux.killSession(target.id);
    sessions.setStatus(target.id, "exited");
    sessions.setArchived(target.id, Date.now());
    broadcast({ type: "sessions_changed" });
    return { ok: true, name: target.name };
  });

  app.patch<{ Params: { id: string }; Body: { name?: string; pinned?: boolean } }>(
    "/api/sessions/:id",
    async (req, reply) => {
      const row = sessions.get(req.params.id);
      if (!row || !scopeAllows(req.authUser, row.project_path))
        return reply.code(404).send({ error: "not found" });
      if (typeof req.body?.pinned === "boolean") {
        sessions.setPinned(row.id, req.body.pinned);
        broadcast({ type: "sessions_changed" });
        return { ok: true };
      }
      const name = req.body?.name?.trim().slice(0, 80);
      if (!name) return reply.code(400).send({ error: "empty name" });
      sessions.rename(row.id, name);
      broadcast({ type: "sessions_changed" });
      return { ok: true };
    }
  );

  app.delete<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const row = sessions.get(req.params.id);
    if (!row || !scopeAllows(req.authUser, row.project_path))
      return reply.code(404).send({ error: "not found" });
    await tmux.killSession(row.id);
    sessions.remove(row.id);
    removeHookSettings(row.id);
    removeLauncher(row.id);
    broadcast({ type: "sessions_changed" });
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { cols?: string; rows?: string } }>(
    "/ws/sessions/:id/attach",
    { websocket: true },
    async (socket, req) => {
      const row = sessions.get(req.params.id);
      // scope first: an out-of-scope session must not even leak liveness
      if (row && !scopeAllows(req.authUser, row.project_path)) {
        socket.close(4403, "outside your shared canvas");
        return;
      }
      if (!row || !(await tmux.hasSession(row.id))) {
        socket.close(4404, "session not found");
        return;
      }
      const cols = Number(req.query.cols ?? 80);
      const rows = Number(req.query.rows ?? 24);
      // revoking an invite must cut live terminals too, not just the dashboard
      if (req.authUser) trackUserSocket(req.authUser.email, socket);
      bridgeSession(socket, row.id, cols, rows);
    }
  );
}
