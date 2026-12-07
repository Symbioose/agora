import { useEffect, useState } from "react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { api, type ClaudeAccount, type Session } from "@/api";
import { serverEvents } from "@/events";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu";

/** One account list for every terminal header, not one fetch per card. */
type Store = { accounts: ClaudeAccount[]; byProject: Record<string, string | null> };
let cache: Store = { accounts: [], byProject: {} };
const listeners = new Set<(s: Store) => void>();
let inflight: Promise<void> | null = null;
function reload() {
  inflight ??= api
    .listAccounts()
    .then(({ accounts, byProject }) => {
      cache = { accounts, byProject };
      for (const l of listeners) l(cache);
    })
    // a guest gets 403: no accounts, no badge
    .catch(() => {})
    .finally(() => (inflight = null));
  return inflight;
}
serverEvents.subscribe((m) => {
  if (m.type === "accounts_changed") void reload();
});

function useAccounts(): Store {
  const [store, setStore] = useState(cache);
  useEffect(() => {
    listeners.add(setStore);
    if (!cache.accounts.length) void reload();
    return () => void listeners.delete(setStore);
  }, []);
  return store;
}

// the default account first, then each added one in its own hue
const HUES = [
  "bg-emerald-500/10 text-emerald-400",
  "bg-violet-500/15 text-violet-300",
  "bg-sky-500/10 text-sky-400",
  "bg-amber-500/10 text-amber-400",
];

/**
 * Which Claude account THIS terminal bills to, always on its header — and the
 * switch, right there: picking another account relaunches the agent signed in
 * as it, on the same conversation. The project remembers the last choice for
 * the next terminals, so there is nothing to set before launching.
 */
export function AccountBadge({ session }: { session: Session }) {
  const { accounts, byProject } = useAccounts();
  const [busy, setBusy] = useState(false);
  if (session.harness !== "claude" || !accounts.length) return null;
  // null = a session from before per-terminal accounts: it runs (and revives)
  // as its project's account, so that is what it shows
  const currentId = session.account ?? byProject[session.project_path] ?? "";
  const found = accounts.findIndex((a) => a.id === currentId);
  const choices = accounts;
  const index = Math.max(0, found);
  const current = accounts[index];

  // no early return on the account shown: the row can say Personal while the
  // pane still runs on Work (a switch waiting for a turn), and picking it
  // again is how you push it through — the server no-ops when already there
  const choose = async (id: string) => {
    const target = accounts.find((a) => a.id === id);
    setBusy(true);
    try {
      let res = await api.setSessionAccount(session.id, id);
      if (!res.ok) {
        const go = window.confirm(
          `${session.name} is in the middle of a turn. Relaunch it on ${target?.label} now? The turn in progress stops.`
        );
        if (!go) return;
        res = await api.setSessionAccount(session.id, id, true);
      }
      toast.success(`${session.name} now signs in as ${target?.label}`, {
        description: res.ok && res.relaunched ? "Relaunched on the same conversation." : undefined,
      });
    } catch (e) {
      toast.error("Could not switch account", { description: String(e) });
    } finally {
      setBusy(false);
    }
  };

  // the whole project at once: twenty-five terminals one menu at a time was
  // twenty-five relaunches by hand
  const project = session.project_path.split("/").filter(Boolean).pop() ?? "project";
  const moveProject = async (id: string) => {
    const target = accounts.find((a) => a.id === id);
    if (
      !window.confirm(
        `Move every Claude terminal of ${project} to ${target?.label}?\n\nIdle agents relaunch now on the same conversation; busy ones switch when their turn ends.`
      )
    )
      return;
    setBusy(true);
    try {
      const res = await api.applyProjectAccount(session.project_path, id);
      const n = res.relaunching.length + res.deferred.length + res.stored;
      toast.success(
        n ? `${project}: ${n} terminal${n > 1 ? "s" : ""} moved to ${target?.label}` : `${project} is already on ${target?.label}`,
        {
          description:
            [
              res.relaunching.length && `${res.relaunching.length} relaunching now`,
              res.deferred.length && `${res.deferred.length} at the end of their turn (${res.deferred.join(", ")})`,
              res.stored && `${res.stored} stopped or archived, on their next start`,
            ]
              .filter(Boolean)
              .join(" · ") || undefined,
          duration: 10_000,
        }
      );
    } catch (e) {
      toast.error("Could not move the project", { description: String(e) });
    } finally {
      setBusy(false);
    }
  };

  /** agora cannot do the OAuth dance: prepare the isolated config dir, then
   *  open a terminal pointed at it where `claude` runs the real login. */
  const add = async () => {
    const label = window.prompt(
      "Name this Claude account (Personal, Work…).\n\nA terminal will open — run `claude` in it and sign in.",
      ""
    );
    if (label === null || !label.trim()) return;
    setBusy(true);
    try {
      const { account } = await api.createAccount(label.trim());
      await api.loginAccount(account.id);
      void reload();
      toast.success(`Terminal opened for ${account.label}`, {
        description: "Run `claude` there and sign in — the tokens land in that account only.",
        duration: 12_000,
      });
    } catch (e) {
      toast.error("Could not add the account", { description: String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Menu>
      <MenuTrigger
        aria-label={`Claude account: ${current.label}`}
        title={`Signs in as ${current.email ?? current.label} — click to switch`}
        disabled={busy}
        className={cn(
          "nodrag shrink-0 rounded-full px-2 py-px text-[10px] font-medium transition-opacity hover:opacity-80",
          HUES[index % HUES.length],
          busy && "opacity-50"
        )}
      >
        {found < 0 ? "Unknown account" : current.label}
      </MenuTrigger>
      <MenuPopup side="bottom" align="end" className="min-w-64">
        <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
          Switching relaunches this agent on the same conversation.
        </p>
        <MenuSeparator />
        {choices.map((a) => (
          <MenuItem key={a.id || "__default"} onClick={() => choose(a.id)} disabled={busy}>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className={cn("truncate", a.id === currentId && "font-medium text-foreground")}>
                {a.label}
              </span>
              <span className="min-w-0 truncate text-[10px] text-muted-foreground">
                {a.loggedIn ? (a.email ?? "signed in") : "not signed in"}
              </span>
            </span>
            {a.id === currentId && <span className="text-[10px] text-muted-foreground">current</span>}
          </MenuItem>
        ))}
        <MenuSeparator />
        <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
          Every Claude terminal of <span className="text-foreground">{project}</span>:
        </p>
        {choices.map((a) => (
          <MenuItem key={`all-${a.id || "__default"}`} onClick={() => moveProject(a.id)} disabled={busy || !a.loggedIn}>
            <span className="truncate">Move all to {a.label}</span>
            {!a.loggedIn && <span className="ml-auto text-[10px] text-muted-foreground">not signed in</span>}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem onClick={add} disabled={busy}>
          Add a Claude account…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
