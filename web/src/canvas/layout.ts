/**
 * "Tidy up" for the canvas: one click turns a pile of terminals into a map.
 *
 * Links are what the canvas MEANS (who may read whom, who spawned whom), so
 * the layout follows them: every linked group becomes a tree hanging from its
 * most connected node, groups sit side by side, and whatever is linked to
 * nothing is shelved in a tidy block after them. Pure function — no React —
 * so deploy/gate-layout.mjs can pin it.
 */

export interface LayoutNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface LayoutEdge {
  source: string;
  target: string;
}

const GAP_X = 80; // between siblings
const GAP_Y = 140; // between a parent and its children
const GAP_GROUP = 200; // between groups
/** More leaf children than this and they ring their parent instead of
 *  forming one row: a hub with fifteen workers would otherwise be a mile-wide
 *  line, and a grid makes its links cut through the first row. */
const STAR_FROM = 5;
/** Sectors kept free on the ring: above for the link to the parent's own
 *  parent, below for its branches. */
const STAR_GAP = (35 * Math.PI) / 180;

interface Tree {
  node: LayoutNode;
  kids: Tree[];
}

/** A placed block: relative positions inside a w×h box. */
interface Block {
  w: number;
  h: number;
  pos: Map<string, { x: number; y: number }>;
}

function leafGrid(leaves: LayoutNode[]): Block {
  const cols = Math.ceil(Math.sqrt(leaves.length * 1.5));
  const colW = Math.max(...leaves.map((n) => n.w));
  const pos = new Map<string, { x: number; y: number }>();
  let rowY = 0;
  let w = 0;
  for (let i = 0; i < leaves.length; i += cols) {
    const row = leaves.slice(i, i + cols);
    row.forEach((n, j) => pos.set(n.id, { x: j * (colW + GAP_X), y: rowY }));
    w = Math.max(w, row.length * (colW + GAP_X) - GAP_X);
    rowY += Math.max(...row.map((n) => n.h)) + GAP_Y / 2;
  }
  return { w, h: rowY - GAP_Y / 2, pos };
}

/** Lay blocks side by side under `top`, centred; returns the merged block. */
function row(parts: Block[], into: Map<string, { x: number; y: number }>, top: number, width: number) {
  const rowW = parts.reduce((s, b) => s + b.w, 0) + GAP_X * (parts.length - 1);
  let x = (width - rowW) / 2;
  let bottom = top;
  for (const b of parts) {
    for (const [id, p] of b.pos) into.set(id, { x: x + p.x, y: top + p.y });
    x += b.w + GAP_X;
    bottom = Math.max(bottom, top + b.h);
  }
  return { rowW, bottom };
}

/** A hub and its many leaves: leaves on a ring around it, in the direction
 *  each one already sat from the hub (so a second tidy is a no-op and the
 *  hand's arrangement survives), branches hanging below the ring. */
function starBlock(hub: LayoutNode, leaves: LayoutNode[], branches: Block[], hasParent: boolean): Block {
  const cx0 = hub.x + hub.w / 2;
  const cy0 = hub.y + hub.h / 2;
  // clockwise angle from "up", in [0, 2π)
  const angleOf = (n: LayoutNode) => {
    const a = Math.atan2(n.x + n.w / 2 - cx0, -(n.y + n.h / 2 - cy0));
    return a < 0 ? a + 2 * Math.PI : a;
  };
  const arcs: [number, number][] = [];
  const top = hasParent ? STAR_GAP : 0;
  if (branches.length) arcs.push([top, Math.PI - STAR_GAP], [Math.PI + STAR_GAP, 2 * Math.PI - top]);
  else arcs.push([top, 2 * Math.PI - top]);
  const total = arcs.reduce((s, [a, b]) => s + b - a, 0);
  const sorted = [...leaves].sort((a, b) => angleOf(a) - angleOf(b) || a.id.localeCompare(b.id));
  const lw = Math.max(...leaves.map((n) => n.w));
  const lh = Math.max(...leaves.map((n) => n.h));
  const r = Math.max(
    (sorted.length * (lw + GAP_X)) / total,
    hub.w / 2 + lw / 2 + GAP_X,
    hub.h / 2 + lh / 2 + GAP_Y
  );
  const step = total / sorted.length;
  const raw = new Map<string, { x: number; y: number }>();
  raw.set(hub.id, { x: -hub.w / 2, y: -hub.h / 2 });
  sorted.forEach((n, k) => {
    let off = (k + 0.5) * step;
    let theta = arcs[0][0];
    for (const [a, b] of arcs) {
      if (off <= b - a) {
        theta = a + off;
        break;
      }
      off -= b - a;
    }
    raw.set(n.id, { x: r * Math.sin(theta) - n.w / 2, y: -r * Math.cos(theta) - n.h / 2 });
  });
  const all = [hub, ...sorted];
  const minX = Math.min(...all.map((n) => raw.get(n.id)!.x));
  const minY = Math.min(...all.map((n) => raw.get(n.id)!.y));
  const pos = new Map<string, { x: number; y: number }>();
  let w = 0;
  let h = 0;
  for (const n of all) {
    const p = raw.get(n.id)!;
    pos.set(n.id, { x: p.x - minX, y: p.y - minY });
    w = Math.max(w, p.x - minX + n.w);
    h = Math.max(h, p.y - minY + n.h);
  }
  if (!branches.length) return { w, h, pos };
  // branches below the ring, centred on the hub
  const rowW = branches.reduce((s, b) => s + b.w, 0) + GAP_X * (branches.length - 1);
  const hubCx = pos.get(hub.id)!.x + hub.w / 2;
  const shift = Math.max(0, rowW / 2 - hubCx);
  if (shift) for (const [id, p] of pos) pos.set(id, { x: p.x + shift, y: p.y });
  const width = Math.max(w + shift, hubCx + shift + rowW / 2);
  const tmp = new Map<string, { x: number; y: number }>();
  const { bottom } = row(branches, tmp, h + GAP_Y, rowW);
  const left = hubCx + shift - rowW / 2;
  for (const [id, p] of tmp) pos.set(id, { x: left + p.x, y: p.y });
  return { w: width, h: bottom, pos };
}

/** Classic top-down tree: each subtree is a block, children side by side,
 *  the parent centred over them. */
function treeBlock(t: Tree, hasParent = false): Block {
  const pos = new Map<string, { x: number; y: number }>();
  if (!t.kids.length) {
    pos.set(t.node.id, { x: 0, y: 0 });
    return { w: t.node.w, h: t.node.h, pos };
  }
  const leaves = t.kids.filter((k) => !k.kids.length).map((k) => k.node);
  const branches = t.kids.filter((k) => k.kids.length).map((k) => treeBlock(k, true));
  if (leaves.length > STAR_FROM) return starBlock(t.node, leaves, branches, hasParent);
  const parts: Block[] = [...branches, ...leaves.map((l) => treeBlock({ node: l, kids: [] }))];

  const rowW = parts.reduce((s, b) => s + b.w, 0) + GAP_X * (parts.length - 1);
  const w = Math.max(t.node.w, rowW);
  const { bottom } = row(parts, pos, t.node.h + GAP_Y, w);
  pos.set(t.node.id, { x: (w - t.node.w) / 2, y: 0 });
  return { w, h: bottom, pos };
}

export function tidyLayout(
  nodes: LayoutNode[],
  edges: LayoutEdge[]
): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  if (!nodes.length) return out;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set()]));
  for (const e of edges) {
    if (e.source === e.target || !byId.has(e.source) || !byId.has(e.target)) continue;
    adj.get(e.source)!.add(e.target);
    adj.get(e.target)!.add(e.source);
  }
  // reading order of the CURRENT canvas breaks every tie, so tidying twice
  // changes nothing and the layout keeps the order the hand gave it
  const reading = (a: LayoutNode, b: LayoutNode) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id);

  // connected components, each grown as a BFS tree from its best-linked node
  const seen = new Set<string>();
  const groups: Block[] = [];
  const loners: LayoutNode[] = [];
  const sorted = [...nodes].sort(
    (a, b) => adj.get(b.id)!.size - adj.get(a.id)!.size || reading(a, b)
  );
  for (const root of sorted) {
    if (seen.has(root.id)) continue;
    if (!adj.get(root.id)!.size) {
      seen.add(root.id);
      loners.push(root);
      continue;
    }
    seen.add(root.id);
    const tree: Tree = { node: root, kids: [] };
    let frontier = [tree];
    while (frontier.length) {
      const next: Tree[] = [];
      for (const t of frontier) {
        const kids = [...adj.get(t.node.id)!]
          .filter((id) => !seen.has(id))
          .map((id) => byId.get(id)!)
          // reading order: a grid of leaves reads row by row, so this is
          // the order it was laid out in and a second tidy keeps it
          .sort(reading);
        for (const k of kids) {
          seen.add(k.id);
          const kt = { node: k, kids: [] };
          t.kids.push(kt);
          next.push(kt);
        }
      }
      frontier = next;
    }
    groups.push(treeBlock(tree));
  }
  if (loners.length) groups.push(leafGrid(loners.sort(reading)));

  // shelf-pack the groups into rows about as wide as the whole thing is tall
  const area = groups.reduce((s, b) => s + (b.w + GAP_GROUP) * (b.h + GAP_GROUP), 0);
  const maxRow = Math.max(Math.sqrt(area) * 1.6, ...groups.map((b) => b.w));
  // rounded apart from the offsets: rounding the sum drifts a pixel per tidy
  const left = Math.round(Math.min(...nodes.map((n) => n.x)));
  const top = Math.round(Math.min(...nodes.map((n) => n.y)));
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const b of groups) {
    if (x > 0 && x + b.w > maxRow) {
      x = 0;
      y += rowH + GAP_GROUP;
      rowH = 0;
    }
    for (const [id, p] of b.pos) out.set(id, { x: left + Math.round(x + p.x), y: top + Math.round(y + p.y) });
    x += b.w + GAP_GROUP;
    rowH = Math.max(rowH, b.h);
  }
  return out;
}
