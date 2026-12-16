/** When each session last spoke through a lifecycle hook (in memory). The
 *  watchdog only trusts "the screen looks idle" once hooks have been quiet:
 *  a sub-agent running tools makes a parent flip working↔idle on screen. */
const bootAt = Date.now(); // a session never heard from counts as heard at startup
const lastHookAt = new Map<string, number>();
export const noteHook = (id: string) => void lastHookAt.set(id, Date.now());
export const msSinceHook = (id: string) => Date.now() - (lastHookAt.get(id) ?? bootAt);
export const forgetSession = (id: string) => void lastHookAt.delete(id);
