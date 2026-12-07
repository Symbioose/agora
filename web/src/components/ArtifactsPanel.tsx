import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
const projectName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
import {
  CheckIcon,
  ExternalLinkIcon,
  FileIcon,
  FileJsonIcon,
  FileTextIcon,
  FileVideoIcon,
  GlobeIcon,
  Link2Icon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { api, type ArtifactEntry } from "@/api";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { Spinner } from "./ui/spinner";

const ALL = "__all__";
const NONE = "__none__";
const PAGE = 36;

function when(ts: number) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(d.getFullYear() !== new Date().getFullYear() && { year: "numeric" }),
  });
}

const KIND_ICON = {
  page: GlobeIcon,
  doc: FileTextIcon,
  pdf: FileTextIcon,
  video: FileVideoIcon,
  data: FileJsonIcon,
  image: FileIcon,
  other: FileIcon,
} as const;

const KIND_LABEL = {
  page: "Page",
  doc: "Doc",
  pdf: "PDF",
  video: "Video",
  data: "Data",
  image: "Image",
  other: "File",
} as const;

function Preview({ a }: { a: ArtifactEntry }) {
  const [failed, setFailed] = useState(false);
  const src = `/artifacts/${encodeURIComponent(a.name)}`;
  const Icon = KIND_ICON[a.kind];
  let inner: ReactNode;
  if (a.kind === "image" && !failed) {
    inner = <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} className="size-full object-cover" />;
  } else if (a.kind === "video" && !failed) {
    inner = (
      <video
        src={`${src}#t=1`}
        muted
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
        className="size-full object-cover"
      />
    );
  } else {
    inner = (
      <div className="flex size-full flex-col items-center justify-center gap-2 text-muted-foreground">
        <Icon className="size-7 opacity-60" />
        <span className="font-mono text-[11px] opacity-60">{a.name.split(".").pop()?.toUpperCase()}</span>
      </div>
    );
  }
  return (
    <div className="relative aspect-[16/10] overflow-hidden bg-muted/60 px-[9%] pt-[7%]">
      <div className="size-full overflow-hidden rounded-t-lg border border-b-0 border-border/70 bg-background shadow-[0_-6px_24px_-12px_rgb(0_0_0/0.5)] transition-transform duration-300 ease-out group-hover:-translate-y-1">
        {inner}
      </div>
    </div>
  );
}

/** Every page the agents published (`agora artifact`): a full-screen gallery
 *  with a signed, expiring link to copy for each. */
export function ArtifactsPanel({
  activeProject,
  open,
  onOpenChange: setOpen,
}: {
  activeProject: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [items, setItems] = useState<ArtifactEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [project, setProject] = useState<string>(ALL);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const searchRef = useRef<HTMLInputElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  // fetched on every open: agents publish all day, and the list is cheap
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    api
      .artifacts()
      .then(({ artifacts }) => {
        if (!live) return;
        setItems(artifacts);
        const here = artifacts.find((a) => a.project === activeProject);
        setProject(here ? here.project! : ALL);
        setQuery("");
      })
      .catch((e) => live && setError(String(e.message ?? e)));
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", esc);
    return () => {
      live = false;
      window.removeEventListener("keydown", esc);
    };
  }, [open, activeProject, setOpen]);

  const groups = useMemo(() => {
    const counts = new Map<string, { n: number; latest: number }>();
    let none = 0;
    for (const a of items ?? []) {
      const g = a.project;
      if (!g) {
        none++;
        continue;
      }
      const c = counts.get(g) ?? { n: 0, latest: 0 };
      c.n++;
      c.latest = Math.max(c.latest, a.updated_at);
      counts.set(g, c);
    }
    return { list: [...counts].sort((a, b) => b[1].latest - a[1].latest), none };
  }, [items]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (items ?? []).filter((a) => {
      const g = a.project;
      if (project === NONE ? g : project !== ALL && g !== project) return false;
      if (!q) return true;
      return [a.title, a.name, a.session ?? "", g ? projectName(g) : ""].join(" ").toLowerCase().includes(q);
    });
  }, [items, project, query]);

  useEffect(() => setLimit(PAGE), [project, query, open]);
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (es) => es.some((e) => e.isIntersecting) && setLimit((l) => l + PAGE),
      { rootMargin: "800px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [shown, open, limit]);

  const share = async (a: ArtifactEntry) => {
    try {
      // Safari drops the click's permission across an await: hand the
      // clipboard a promise now, resolved when the link arrives
      const link = api.shareArtifact(a.name).then(({ path }) => location.origin + path);
      if (typeof ClipboardItem !== "undefined" && "write" in navigator.clipboard) {
        await navigator.clipboard.write([
          new ClipboardItem({ "text/plain": link.then((t) => new Blob([t], { type: "text/plain" })) }),
        ]);
      } else {
        await navigator.clipboard.writeText(await link);
      }
      setCopied(a.name);
      setTimeout(() => setCopied((c) => (c === a.name ? null : c)), 1600);
    } catch (e) {
      setError(`could not copy the link: ${String((e as Error).message ?? e)}`);
    }
  };

  if (!open) return null;

  const iconBtn =
    "flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-35";

  return createPortal(
    <div className="fixed inset-0 z-50 overflow-y-auto bg-background text-foreground" role="dialog" aria-label="Artifacts">
      <div className="mx-auto w-full max-w-6xl px-4 pb-16 pt-8 sm:px-8 sm:pt-12">
        <header className="flex items-start justify-between gap-4">
          <h1 className="font-serif text-3xl tracking-tight sm:text-4xl">Artifacts</h1>
          <button type="button" onClick={() => setOpen(false)} aria-label="Close" className={iconBtn}>
            <XIcon className="size-5" />
          </button>
        </header>

        <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-3">
          <div className="ml-auto flex w-full items-center gap-2 sm:w-auto">
            <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-background px-2.5 sm:w-64 sm:flex-none">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search"
                className="w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
              />
            </label>
            <select
              value={project}
              onChange={(e) => setProject(e.target.value)}
              aria-label="Project"
              className="h-9 max-w-44 rounded-lg border border-border bg-background px-2 text-sm text-foreground"
            >
              <option value={ALL}>All projects</option>
              {groups.list.map(([g, c]) => (
                <option key={g} value={g}>
                  {projectName(g)} ({c.n})
                </option>
              ))}
              {groups.none > 0 && <option value={NONE}>No project ({groups.none})</option>}
            </select>
          </div>
        </div>

        {error && <p className="mt-4 text-sm text-destructive">{error}</p>}
        {!items && !error && (
          <div className="flex justify-center py-24">
            <Spinner />
          </div>
        )}
        {items && shown.length === 0 && (
          <p className="py-24 text-center text-sm text-muted-foreground">
            {items.length === 0 ? (
              <>
                Nothing yet — agents publish here with <code className="font-mono text-xs">agora artifact</code>.
              </>
            ) : (
              "No artifact matches."
            )}
          </p>
        )}

        <ul className="mt-8 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 lg:gap-6">
          {shown.slice(0, limit).map((a) => {
            const g = a.project;
            const href = `/artifacts/${encodeURIComponent(a.name)}`;
            return (
              <li
                key={a.name}
                className="group relative overflow-hidden rounded-2xl border border-border bg-card transition-colors hover:border-foreground/25"
              >
                <a href={href} target="_blank" rel="noreferrer" aria-label={`Open ${a.title}`} className="block">
                  <Preview a={a} />
                </a>
                <div className="flex items-end gap-2 border-t border-border px-4 pb-3.5 pt-3">
                  <a href={href} target="_blank" rel="noreferrer" className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-medium">{a.title}</p>
                    <p className="mt-0.5 truncate text-[13px] text-muted-foreground">
                      {KIND_LABEL[a.kind]} · {when(a.updated_at)}
                      {project === ALL && g && <> · {projectName(g)}</>}
                    </p>
                  </a>
                  <div className="-mr-1.5 flex shrink-0 items-center">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            onClick={() => share(a)}
                            aria-label="Copy link"
                            className={cn(iconBtn, "opacity-0 group-hover:opacity-100 max-sm:opacity-100 focus-visible:opacity-100")}
                          >
                            {copied === a.name ? (
                              <CheckIcon className="size-4 text-emerald-500" />
                            ) : (
                              <Link2Icon className="size-4" />
                            )}
                          </button>
                        }
                      />
                      <TooltipPopup>{copied === a.name ? "Copied" : "Copy link — opens without login for 30 days"}</TooltipPopup>
                    </Tooltip>
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      aria-label="Open in a new tab"
                      className={cn(iconBtn, "opacity-0 group-hover:opacity-100 max-sm:opacity-100 focus-visible:opacity-100")}
                    >
                      <ExternalLinkIcon className="size-4" />
                    </a>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        {shown.length > limit && <div ref={sentinel} className="h-px" />}
      </div>
    </div>,
    document.body
  );
}
