/**
 * Reading an agent's terminal screen. Pure — see deploy/gate-watchdog.mjs.
 * Nothing here types anything: it only decides whether typing is safe.
 */
export type PaneKind = "working" | "dialog" | "typing" | "idle" | "unknown";

const DIALOG =
  /Do you want to|Would you like to|Esc to cancel|Press enter to confirm|\(y\/n\)|\[y\/N\]|❯\s*\d\.\s/i;
// Claude's suggestion ghost text, e.g. `❯ Try "refactor <filepath>"`, is not typing.
const EMPTY_PROMPT = /^❯\s*(Try ".*")?\s*$/;

export function classifyPane(pane: string): PaneKind {
  const lines = pane.split("\n").filter((l) => l.trim()).slice(-25);
  const tail = lines.join("\n");
  if (/esc to interrupt/i.test(tail)) return "working";
  if (DIALOG.test(tail)) return "dialog";
  // the composer is the LAST `❯` line: earlier ones are the user's past messages
  const last = [...lines].reverse().find((l) => l.startsWith("❯"));
  if (last === undefined) return "unknown";
  return EMPTY_PROMPT.test(last.trim()) ? "idle" : "typing";
}

/** Something is on screen that a typed line + Enter could answer by accident. */
export const isDialog = (pane: string) => classifyPane(pane) === "dialog";
