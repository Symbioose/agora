// Pure checks for the screen classifier: node deploy/gate-watchdog.mjs
import { classifyPane } from "../server/dist/screen.js";
const cases = [
  ["working shows the interrupt hint", "· Misting… (5m)\n❯ \n  ⏵⏵ bypass permissions on · esc to interrupt", "working"],
  ["empty prompt, nothing running is idle", "╰──╯\n❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)", "idle"],
  ["old user messages in history do not make it 'typing'", "❯ fais X\n● fait.\n\n❯ \n  ⏵⏵ bypass permissions on", "idle"],
  ["a half-typed message is typing, never idle", "● fait.\n❯ je voulais dire que\n  ⏵⏵ bypass permissions on", "typing"],
  ["suggestion ghost text is not typing", '❯ Try "refactor <filepath>"\n  ⏵⏵ bypass permissions on', "idle"],
  ["permission dialog is never idle", "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel", "dialog"],
  ["a menu cursor on option 2 is a dialog", "Select model\n  1. Opus\n❯ 2. Sonnet", "dialog"],
  ["codex confirmation is a dialog", "Would you like to run the following command?\n  Press enter to confirm", "dialog"],
  ["a blank screen proves nothing", "\n\n", "unknown"],
  ["prose ending in a question is not a dialog", "Voilà. Do you want to merge it now? (y/n)\n\n❯ \n  ⏵⏵ bypass permissions on", "idle"],
  ["prose quoting the interrupt hint is not 'working'", "Le footer dit « esc to interrupt » quand ça tourne.\n❯ \n  ⏵⏵ bypass permissions on", "idle"],
  ["an old numbered user message is not a menu", "❯ 1. corrige ça\n● fait\n❯ \n  ⏵⏵ bypass permissions on", "idle"],
  ["bash prompt with no composer is unknown", "agora@host:~$ ", "unknown"],
];
let bad = 0;
for (const [name, pane, want] of cases) {
  const got = classifyPane(pane);
  console.log(`${got === want ? "PASS" : "FAIL"}  ${name}${got === want ? "" : `  (got ${got})`}`);
  if (got !== want) bad++;
}
console.log(bad ? `${bad} failed` : `${cases.length}/${cases.length} pass`);
process.exit(bad ? 1 : 0);
