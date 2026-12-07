import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { projects, sessions } from "./db.js";

/** What the artifacts directory holds, and where each file came from (ported
 *  from argos). The CLI drops a sidecar in artifact-meta/ at publish time; it
 *  lives outside the served directory on purpose. */
export type ArtifactKind = "page" | "image" | "video" | "pdf" | "doc" | "data" | "other";

export interface ArtifactEntry {
  name: string;
  title: string;
  kind: ArtifactKind;
  size: number;
  updated_at: number;
  project: string | null;
  session: string | null;
}

const KIND: Record<string, ArtifactKind> = {
  ".html": "page", ".htm": "page", ".md": "doc", ".txt": "doc", ".docx": "doc",
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image", ".svg": "image",
  ".mp4": "video", ".webm": "video", ".mov": "video",
  ".pdf": "pdf", ".json": "data", ".csv": "data",
};

function readMeta(name: string): { session_id?: string | null; cwd?: string | null } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(config.dataDir, "artifact-meta", `${name}.json`), "utf8"));
  } catch {
    return null;
  }
}

/** The registered project containing a path, if any. */
function projectContaining(p: string | null | undefined): string | null {
  if (!p) return null;
  for (let dir = path.resolve(p); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (projects.get(dir)) return dir;
  }
  return null;
}

function titleOf(file: string, kind: ArtifactKind, name: string): string {
  const fallback = name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || name;
  if (kind !== "page" && kind !== "doc") return fallback;
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(16384);
    const head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    fs.closeSync(fd);
    const raw =
      head.match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1] ??
      head.match(/<h1[^>]*>([^<]{1,200})<\/h1>/i)?.[1] ??
      head.match(/^#\s+(.{1,200})$/m)?.[1];
    return raw?.replace(/\s+/g, " ").trim() || fallback;
  } catch {
    return fallback;
  }
}

export function listArtifacts(): ArtifactEntry[] {
  const dir = path.join(config.dataDir, "artifacts");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: ArtifactEntry[] = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith(".")) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(dir, name));
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const kind = KIND[path.extname(name).toLowerCase()] ?? "other";
    const meta = readMeta(name);
    const row = meta?.session_id ? sessions.get(meta.session_id) : undefined;
    out.push({
      name,
      title: titleOf(path.join(dir, name), kind, name),
      kind,
      size: st.size,
      updated_at: Math.round(st.mtimeMs),
      project: projectContaining(row?.project_path ?? meta?.cwd),
      session: row?.name ?? null,
    });
  }
  return out.sort((a, b) => b.updated_at - a.updated_at);
}
