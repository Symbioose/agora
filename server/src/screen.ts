/**
 * Reading an agent's terminal screen. Pure — see deploy/gate-watchdog.mjs.
 * Nothing here types anything: it only decides whether typing is safe.
 *
 * Everything is anchored on the COMPOSER — the last `❯` line. Text above it is
 * the agent's own prose and the user's past messages: an answer that ends with
 * "Do you want to merge it now?" or quotes "esc to interrupt" must not read as
 * a dialog or as work in progress, or the message waiting for that agent is
 * parked for good.
 */
export type PaneKind = "working" | "dialog" | "typing" | "idle" | "unknown";

// Claude's suggestion ghost text, e.g. `❯ Try "refactor <filepath>"`, is not typing.
const EMPTY_PROMPT = /^❯\s*(Try ".*")?\s*$/;
const OPTION_LINE = /^❯\s*\d+\.\s/; // `❯ 1. Yes` — a menu, not a composer
const FOOTER_DIALOG = /Esc to cancel|Enter to (confirm|select)|Press enter to confirm/i;
const TAIL_DIALOG = /Would you like to|Do you want to proceed|\(y\/n\)|\[y\/N\]|Press enter to confirm|Esc to cancel/i;

function liveLines(pane: string): string[] {
  return pane.split("\n").filter((l) => l.trim()).slice(-25);
}

const composerIndex = (lines: string[]) => {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].startsWith("❯")) return i;
  return -1;
};

/** What is typed in the composer right now; null when there is no composer. */
export function composerText(pane: string): string | null {
  const lines = liveLines(pane);
  const i = composerIndex(lines);
  return i < 0 ? null : lines[i].replace(/^❯\s?/, "");
}

export function classifyPane(pane: string): PaneKind {
  const lines = liveLines(pane);
  const i = composerIndex(lines);
  if (i < 0) {
    // no `❯` composer (codex, agy, a shell): only a confirmation prompt is knowable
    return TAIL_DIALOG.test(lines.slice(-8).join("\n")) ? "dialog" : "unknown";
  }
  const footer = lines.slice(i + 1).join("\n"); // status line(s) under the composer
  if (OPTION_LINE.test(lines[i].trim()) || FOOTER_DIALOG.test(footer)) return "dialog";
  // the interrupt hint lives in the status line below the composer
  if (/esc to interrupt/i.test(footer) || /esc to interrupt/i.test(lines[i])) return "working";
  return EMPTY_PROMPT.test(lines[i].trim()) ? "idle" : "typing";
}

export const isDialog = (pane: string) => classifyPane(pane) === "dialog";
