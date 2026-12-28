type TreeItem = { id: number; name: string; parentId?: number | null };

// An item at its place in the tree. `treeParentId` is the parent it's drawn
// under: null for a top-level item, and for one whose parent isn't in the list
// (a shared collection whose parent belongs to someone else).
export type TreeNode<T extends TreeItem> = T & {
  depth: number;
  treeParentId: number | null;
  hasChildren: boolean;
};

export type Tree<T extends TreeItem> = {
  // Every item once, each under its parent, siblings by name.
  nodes: TreeNode<T>[];
  byId: Map<number, TreeNode<T>>;
};

export function buildTree<T extends TreeItem>(items: T[]): Tree<T> {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<number | null, T[]>();

  for (const item of items) {
    const parentId =
      item.parentId != null &&
      item.parentId !== item.id &&
      ids.has(item.parentId)
        ? item.parentId
        : null;
    const siblings = children.get(parentId);
    if (siblings) siblings.push(item);
    else children.set(parentId, [item]);
  }

  children.forEach((siblings) =>
    siblings.sort((a, b) => a.name.localeCompare(b.name))
  );

  const nodes: TreeNode<T>[] = [];
  const byId = new Map<number, TreeNode<T>>();

  const add = (item: T, depth: number, treeParentId: number | null) => {
    if (byId.has(item.id)) return;

    const node = {
      ...item,
      depth,
      treeParentId,
      hasChildren: Boolean(children.get(item.id)?.length),
    };
    nodes.push(node);
    byId.set(item.id, node);

    for (const child of children.get(item.id) ?? [])
      add(child, depth + 1, item.id);
  };

  for (const item of children.get(null) ?? []) add(item, 0, null);

  // Items in a parent loop never come up under a top-level item, so each loop
  // starts its own branch rather than dropping out of the list.
  for (const item of items) add(item, 0, null);

  return { nodes, byId };
}

// The ids of the items `id` is drawn under, top level first.
export function ancestorIds<T extends TreeItem>(
  tree: Tree<T>,
  id: number
): number[] {
  const ids: number[] = [];
  let parentId = tree.byId.get(id)?.treeParentId ?? null;

  while (parentId !== null) {
    ids.unshift(parentId);
    parentId = tree.byId.get(parentId)?.treeParentId ?? null;
  }

  return ids;
}

export const matchesSearch = (name: string, search: string) =>
  name.toLowerCase().includes(search.trim().toLowerCase());

// The rows a tree list shows, in order. Without a search, an item's children
// show while it's in `expanded`. With one, every item whose name contains it
// shows under its parents, whatever `expanded` holds.
export function visibleRows<T extends TreeItem>(
  tree: Tree<T>,
  expanded: ReadonlySet<number>,
  search: string
): TreeNode<T>[] {
  if (search.trim()) {
    const shown = new Set<number>();

    for (const node of tree.nodes) {
      if (!matchesSearch(node.name, search)) continue;

      let id: number | null = node.id;
      while (id !== null && !shown.has(id)) {
        shown.add(id);
        id = tree.byId.get(id)?.treeParentId ?? null;
      }
    }

    return tree.nodes.filter((node) => shown.has(node.id));
  }

  const rows: TreeNode<T>[] = [];
  // The depth of the closed item whose children are being skipped.
  let closedDepth = Infinity;

  for (const node of tree.nodes) {
    if (node.depth > closedDepth) continue;

    closedDepth = Infinity;
    rows.push(node);
    if (node.hasChildren && !expanded.has(node.id)) closedDepth = node.depth;
  }

  return rows;
}
