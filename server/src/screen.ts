/**
 * Reading an agent's terminal screen. Pure — see deploy/gate-watchdog.mjs.
 * Nothing here types anything: it only decides whether typing is safe.
 *
 * Claude Code draws: [history/prose] / spinner line / ──── / ❯ composer (one or
 * more rows) / ──── / footer. Everything is anchored on the COMPOSER BLOCK (the
 * last `❯` line and its continuation rows up to the next rule). Text above it is
 * the agent's own prose and the user's past messages: an answer that ends with
 * "Do you want to merge it now?" or quotes "esc to interrupt" must not read as
 * a dialog or as work in progress, or the message waiting is parked for good.
 */
export type PaneKind = "working" | "dialog" | "typing" | "idle" | "unknown";

// Claude's suggestion ghost text, e.g. `❯ Try "refactor <filepath>"`, is not typing.
const GHOST = /^Try ".*"$/;
const OPTION_LINE = /^\s*❯\s*\d+\.\s/; // ` ❯ 1. Yes` — a menu cursor, not a composer
const FOOTER_DIALOG = /Esc to cancel|Enter to (confirm|select)|Press enter to confirm/i;
const TAIL_DIALOG = /Would you like to|Do you want to proceed|\(y\/n\)|\[y\/N\]|Press enter to confirm|Esc to cancel/i;
// `Misting… (5m 4s · ↓ 27.6k tokens)` — the spinner line above the composer
const SPINNER = /…\s*\([^)]*(\d\s*s\b|tokens)/i;
const isRule = (l: string) => /^\s*─{3,}/.test(l);
const isFooterStart = (l: string) => /^\s*(⏵|\? for shortcuts)/.test(l);

function liveLines(pane: string): string[] {
  return pane.split("\n").filter((l) => l.trim()).slice(-25);
}

const composerIndex = (lines: string[]) => {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].startsWith("❯")) return i;
  return -1;
};

/** The composer block: the `❯` row plus its continuation rows (a wrapped or
 *  multi-line draft) up to the closing rule / footer. */
function composerBlock(lines: string[], i: number): { text: string; end: number } {
  const rows = [lines[i].replace(/^❯\s?/, "")];
  let j = i + 1;
  for (; j < lines.length && !isRule(lines[j]) && !isFooterStart(lines[j]); j++) rows.push(lines[j].trim());
  return { text: rows.join(" ").replace(/\s+/g, " ").trim(), end: j };
}

/** What is typed in the composer right now; null when there is no composer. */
export function composerText(pane: string): string | null {
  const lines = liveLines(pane);
  const i = composerIndex(lines);
  return i < 0 ? null : composerBlock(lines, i).text;
}

export function classifyPane(pane: string): PaneKind {
  const lines = liveLines(pane);
  const i = composerIndex(lines);
  if (i < 0) {
    // no `❯` composer (codex, agy, a shell): only a confirmation prompt is knowable
    return TAIL_DIALOG.test(lines.slice(-8).join("\n")) ? "dialog" : "unknown";
  }
  const { text, end } = composerBlock(lines, i);
  const footerLines = lines.slice(end).filter((l) => !isRule(l));
  const footer = footerLines.join("\n"); // status line(s) under the composer
  if (OPTION_LINE.test(lines[i]) || FOOTER_DIALOG.test(footer) || FOOTER_DIALOG.test(lines[i])) return "dialog";
  // the interrupt hint lives in the status line below the composer
  if (/esc to interrupt/i.test(footer) || /esc to interrupt/i.test(lines[i])) return "working";
  // the spinner line sits just above the composer's opening rule
  const above = lines.slice(Math.max(0, i - 4), i);
  if (above.some((l) => SPINNER.test(l))) return "working";
  // a narrow pane truncates the status line ("… · esc to interr…"): the hint may
  // be exactly what was cut off, so the screen proves nothing either way
  if (/…\s*$/.test(footerLines[footerLines.length - 1] ?? "")) return "unknown";
  if (text === "" || GHOST.test(text)) return "idle";
  return "typing";
}

export const isDialog = (pane: string) => classifyPane(pane) === "dialog";
