import { chat, sessions, type SessionRow } from "./db.js";
import { broadcast } from "./events.js";
import * as tmux from "./tmux.js";
import { flushUnread } from "./routes/chat.js";

/**
 * Message-delivery watchdog (claude sessions).
 *
 * A Claude agent's state comes from lifecycle hooks, and two things leave it
 * wrong for good: pressing Esc to interrupt a turn fires NO Stop hook (state
 * stays "working"), and a relaunch resets it to "unknown". A message addressed
 * to such a session is queued "until it finishes its turn" — which never comes
 * — so the sender's report just vanishes. Observed live: an agent sitting at an
 * empty prompt while agora still showed it as "needs_approval".
 *
 * Every few seconds this looks at the terminal itself:
 *   - heal the state when the screen says idle on two checks in a row,
 *   - hand an idle session the messages that have been waiting for it.
 * It never types into a session that shows a working indicator or a dialog.
 */
const EVERY_MS = 10_000;
const MIN_AGE_MS = 8_000; // leave the normal Stop-hook delivery first go
const idleLooks = new Map<string, number>();

export type PaneKind = "working" | "dialog" | "idle" | "unknown";

/** Classify a Claude Code screen. Pure — see deploy/gate-watchdog.mjs. */
export function classifyPane(pane: string): PaneKind {
  const tail = pane.split("\n").filter((l) => l.trim()).slice(-25).join("\n");
  if (/esc to interrupt/i.test(tail)) return "working";
  if (/Do you want to|Esc to cancel|❯\s*1\.\s/i.test(tail)) return "dialog";
  if (/^❯/m.test(tail)) return "idle";
  return "unknown";
}

async function sweepOne(s: SessionRow) {
  const pane = await tmux.captureScreen(s.id).catch(() => "");
  const kind = classifyPane(pane);
  if (kind !== "idle") {
    idleLooks.delete(s.id);
    return;
  }
  const looks = (idleLooks.get(s.id) ?? 0) + 1;
  idleLooks.set(s.id, looks);
  if (s.agent_state !== "idle") {
    if (looks < 2) return; // one quiet frame is not proof
    sessions.setAgentState(s.id, "idle");
    broadcast({ type: "session_state", id: s.id, agent_state: "idle" }, { project: s.project_path });
    console.log(`[watchdog] ${s.name}: state ${s.agent_state} -> idle (screen is at the prompt)`);
  }
  const waiting = chat
    .peekUnread(s.id, s.project_path, s.name)
    .some((m) => Date.now() - m.created_at >= MIN_AGE_MS);
  if (waiting) {
    const n = await flushUnread(s).catch((e) => {
      console.warn(`[watchdog] ${s.name}: delivery failed: ${e}`);
      return 0;
    });
    if (n) console.log(`[watchdog] ${s.name}: delivered ${n} queued message(s)`);
  }
}

export function startDeliveryWatchdog() {
  setInterval(() => {
    for (const s of sessions.all()) {
      if (s.harness !== "claude" || s.status !== "running" || s.archived_at != null) continue;
      void sweepOne(s).catch(() => {});
    }
  }, EVERY_MS).unref();
}
