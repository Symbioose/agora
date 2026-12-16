// Pure checks for the screen classifier: node deploy/gate-watchdog.mjs
import { classifyPane } from "../server/dist/screen.js";
const R = "────────────────────────────────────────────────";
const cases = [
  ["working shows the interrupt hint", `· Misting… (5m)\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on · esc to interrupt`, "working"],
  ["empty prompt, nothing running is idle", `╰──╯\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`, "idle"],
  ["old user messages in history do not make it 'typing'", `❯ fais X\n● fait.\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on`, "idle"],
  ["a half-typed message is typing, never idle", `● fait.\n${R}\n❯ je voulais dire que\n${R}\n  ⏵⏵ bypass permissions on`, "typing"],
  ["a draft whose first row is blank is typing", `${R}\n❯ \n  draft humain en cours\n${R}\n  ⏵⏵ bypass permissions on`, "typing"],
  ["a wrapped long draft is typing", `${R}\n❯ une très longue phrase qui\n  continue sur la ligne suivante\n${R}\n  ⏵⏵ bypass permissions on`, "typing"],
  ["suggestion ghost text is not typing", `${R}\n❯ Try "refactor <filepath>"\n${R}\n  ⏵⏵ bypass permissions on`, "idle"],
  ["permission dialog is never idle", "Do you want to proceed?\n ❯ 1. Yes\n   2. No\nEsc to cancel", "dialog"],
  ["codex confirmation is a dialog", "Would you like to run the following command?\n  Press enter to confirm", "dialog"],
  ["a blank screen proves nothing", "\n\n", "unknown"],
  ["prose ending in a question is not a dialog", `Voilà. Do you want to merge it now? (y/n)\n\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on`, "idle"],
  ["prose quoting the interrupt hint is not 'working'", `Le footer dit « esc to interrupt » quand ça tourne.\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on`, "idle"],
  ["an old numbered user message is not a menu", `❯ 1. corrige ça\n● fait\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on`, "idle"],
  ["bash prompt with no composer is unknown", "agora@host:~$ ", "unknown"],
  ["spinner line above the composer is working even without the hint", `✻ Concocting… (6s · ↓ 111 tokens)\n${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on`, "working"],
  ["a narrow pane that cut the status line proves nothing", `${R}\n❯ \n${R}\n  ⏵⏵ bypass permissions on · 1 shell · esc to interr…`, "unknown"],
];
let bad = 0;
for (const [name, pane, want] of cases) {
  const got = classifyPane(pane);
  console.log(`${got === want ? "PASS" : "FAIL"}  ${name}${got === want ? "" : `  (got ${got})`}`);
  if (got !== want) bad++;
}
console.log(bad ? `${bad} failed` : `${cases.length}/${cases.length} pass`);
process.exit(bad ? 1 : 0);
