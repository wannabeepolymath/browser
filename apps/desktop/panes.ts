export const paneMin = 384;
export const paneHeight = 180;
export const divider = 20;
export const paneLimit = 6;
export type Direction = "right" | "down";
type Node = Split | string;
export type Split = {
  id: string;
  direction: Direction;
  ratio: number;
  first: Node;
  second: Node;
  ids: string[];
};
type Rect = { left: number; top: number; width: number; height: number };
export type Handle = {
  id: string;
  down: boolean;
  min: number;
  max: number;
  position: number;
  available: number;
  rect: Rect;
};

const ids = (node: Node) => (typeof node === "string" ? [node] : node.ids);

function branch(
  first: Node,
  second: Node,
  parent: Pick<Split, "id" | "ratio" | "direction">,
): Split {
  return { ...parent, first, second, ids: [...ids(first), ...ids(second)] };
}

// Rebuild only the path to the leaf. Removing it promotes its sibling, including any subtrees.
function replace(node: Node, target: string, replacement?: Split): Node | undefined {
  if (typeof node === "string") return node === target ? replacement : node;
  if (!node.ids.includes(target)) return node;
  const first = replace(node.first, target, replacement);
  const second = replace(node.second, target, replacement);
  if (!first) return second;
  if (!second) return first;
  return branch(first, second, node);
}

export function removePane(split: Split, target: string) {
  const next = replace(split, target);
  return typeof next === "string" ? undefined : next;
}

export function sibling(split: Split, id: string): string | undefined {
  if (split.first === id) return ids(split.second)[0];
  if (split.second === id) return ids(split.first).at(-1);
  const child = ids(split.first).includes(id) ? split.first : split.second;
  if (typeof child !== "string") return sibling(child, id);
}

export function findSplit(node: Node, id: string): Split | undefined {
  if (typeof node === "string") return;
  return node.id === id ? node : (findSplit(node.first, id) ?? findSplit(node.second, id));
}

function minimum(node: Node): Pick<Rect, "width" | "height"> {
  if (typeof node === "string") return { width: paneMin, height: paneHeight };
  const a = minimum(node.first);
  const b = minimum(node.second);
  return node.direction === "down"
    ? { width: Math.max(a.width, b.width), height: a.height + divider + b.height }
    : { width: a.width + divider + b.width, height: Math.max(a.height, b.height) };
}

export function addPane(
  split: Split | undefined,
  active: string,
  other: string,
  direction: Direction,
  width: number,
  height: number,
  id: string = crypto.randomUUID(),
): Split | string {
  const current = split?.ids.includes(active) ? split : undefined;
  if (active === other || current?.ids.includes(other))
    return "Choose a tab outside the split view.";
  if (current && current.ids.length >= paneLimit)
    return `Split view supports up to ${paneLimit} panes.`;
  const child = branch(active, other, { id, direction, ratio: 0.5 });
  const next = current ? (replace(current, active, child) as Split) : child;
  const min = minimum(next);
  if (width < min.width) return "Make the window wider to use split view.";
  if (height < min.height) return "Make the window taller to use split view.";
  return next;
}

// Both the renderer and native views use integral bounds relative to the page area.
export function paneLayout(
  split: Split | undefined,
  active: string,
  width: number,
  height: number,
) {
  const panes = new Map<string, Rect>();
  const handles: Handle[] = [];
  function place(node: Node, rect: Rect) {
    if (typeof node === "string") {
      panes.set(node, rect);
      return;
    }
    const down = node.direction === "down";
    const size = down ? "height" : "width";
    const start = down ? "top" : "left";
    const available = rect[size] - divider;
    const min = minimum(node.first)[size];
    const max = available - minimum(node.second)[size];
    const position = Math.max(min, Math.min(max, Math.round(available * node.ratio)));
    handles.push({
      id: node.id,
      down,
      min,
      max,
      position,
      available,
      rect: { ...rect, [start]: rect[start] + position, [size]: divider },
    });
    place(node.first, { ...rect, [size]: position });
    place(node.second, {
      ...rect,
      [start]: rect[start] + position + divider,
      [size]: available - position,
    });
  }
  const min = split && minimum(split);
  const fits = min && width >= min.width && height >= min.height;
  place(fits && split?.ids.includes(active) ? split : active, { left: 0, top: 0, width, height });
  return { panes, handles };
}
