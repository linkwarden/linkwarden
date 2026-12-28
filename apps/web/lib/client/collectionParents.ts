type CollectionItem = { name: string; parentId?: number | null };

// The collections `id` sits under, top level first. Stops at a parent that
// isn't in `collectionsById`, such as the parent of a collection shared from
// someone else's, and before a parent cycle comes back round.
export default function collectionParents<T extends CollectionItem>(
  collectionsById: ReadonlyMap<number, T>,
  id: number
): T[] {
  const parents: T[] = [];
  const visited = new Set<number>([id]);
  let parentId = collectionsById.get(id)?.parentId;

  while (parentId != null && !visited.has(parentId)) {
    const parent = collectionsById.get(parentId);
    if (!parent) break;

    visited.add(parentId);
    parents.push(parent);
    parentId = parent.parentId;
  }

  return parents.reverse();
}
