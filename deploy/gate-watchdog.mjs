// Pure checks for the delivery watchdog's screen classifier: node deploy/gate-watchdog.mjs
import { classifyPane } from "../server/dist/watchdog.js";
const cases = [
  ["working shows the interrupt hint", "· Misting… (5m)\n❯ \n  ⏵⏵ bypass permissions on · esc to interrupt", "working"],
  ["empty prompt, nothing running is idle", "╰──╯\n❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)", "idle"],
  ["permission dialog is never idle", "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel", "dialog"],
  ["a blank screen proves nothing", "\n\n", "unknown"],
];
let bad = 0;
for (const [name, pane, want] of cases) {
  const got = classifyPane(pane);
  console.log(`${got === want ? "PASS" : "FAIL"}  ${name}`);
  if (got !== want) bad++;
}
console.log(bad ? `${bad} failed` : `${cases.length}/${cases.length} pass`);
process.exit(bad ? 1 : 0);
