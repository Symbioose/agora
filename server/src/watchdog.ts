import { chat, sessions } from "./db.js";
import { broadcast } from "./events.js";
import * as tmux from "./tmux.js";
import { drainUnread } from "./routes/chat.js";
import { classifyPane, composerText } from "./screen.js";
import { msSinceHook, forgetSession } from "./sessionActivity.js";

export { classifyPane };

/**
 * Message-delivery watchdog.
 *
 * A Claude agent's state comes from lifecycle hooks, and two things leave it
 * wrong for good: pressing Esc to interrupt a turn fires NO Stop hook (state
 * stays "working"), and a relaunch resets it to "unknown". A message addressed
 * to such a session is queued "until it finishes its turn" — which never comes
 * — so the sender's report just vanishes. Observed live: an agent sitting at an
 * empty prompt while agora still showed it as "needs_approval".
 *
 * Every few seconds, per session, this looks at the terminal itself:
 *   - claude: heal the state to idle only when the screen has been the SAME
 *     idle prompt on two checks in a row AND no hook has spoken for 20 s (a
 *     parent whose sub-agent is running tools looks idle between hooks);
 *   - any agent harness: hand the session the messages waiting for it
 *     (drainUnread refuses a dialog, a dead pane, a half-typed prompt).
 */
const EVERY_MS = 10_000;
const MIN_AGE_MS = 8_000; // leave the normal send / Stop-hook delivery first go
const HOOK_QUIET_MS = 20_000;
const INJECTABLE = new Set(["claude", "codex", "opencode", "gemini", "antigravity"]);

const seen = new Map<string, { key: string; count: number }>();
const sweeping = new Set<string>(); // never two sweeps on one session

async function sweepOne(id: string) {
  const s = sessions.get(id);
  if (!s || s.status !== "running" || s.archived_at != null || !INJECTABLE.has(s.harness)) {
    seen.delete(id);
    forgetSession(id);
    return;
  }
  if (s.harness === "claude") {
    const screen = await tmux.captureScreen(id).catch(() => "");
    if (classifyPane(screen) !== "idle") {
      seen.delete(id);
    } else {
      // the same EMPTY composer twice — not the whole screen, whose status line
      // (clock, counters, rotating tips) never holds still
      const key = `idle|${composerText(screen)}`;
      const prev = seen.get(id);
      const count = prev && prev.key === key ? prev.count + 1 : 1;
      seen.set(id, { key, count });
      const fresh = sessions.get(id); // the state may have moved while we looked
      if (fresh && fresh.agent_state !== "idle" && count >= 2 && msSinceHook(id) >= HOOK_QUIET_MS) {
        sessions.setAgentState(id, "idle");
        broadcast({ type: "session_state", id, agent_state: "idle" }, { project: s.project_path });
        console.log(`[watchdog] ${s.name}: state ${fresh.agent_state} -> idle (screen is at the prompt)`);
      }
    }
    // a working / half-typed / unproven claude is served by its Stop hook instead
    if (sessions.get(id)?.agent_state !== "idle") return;
  }
  const { n } = await drainUnread(id, { minAgeMs: MIN_AGE_MS }).catch((e) => {
    console.warn(`[watchdog] ${s.name}: delivery failed: ${e}`);
    return { n: 0 };
  });
  if (n) console.log(`[watchdog] ${s.name}: delivered ${n} queued message(s)`);
}

export function startDeliveryWatchdog() {
  // sessions that predate their cursor must not replay the whole history
  for (const s of sessions.all()) chat.initCursor(s.id, s.project_path);
  setInterval(() => {
    for (const s of sessions.all()) {
      if (sweeping.has(s.id)) continue;
      sweeping.add(s.id);
      void sweepOne(s.id)
        .catch(() => {})
        .finally(() => sweeping.delete(s.id));
    }
  }, EVERY_MS).unref();
}
