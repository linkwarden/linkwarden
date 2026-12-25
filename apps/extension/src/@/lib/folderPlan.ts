export type FolderSegment = { id: string; name: string };

type FolderStep = { name: string; parent: number; path: string };

export type FolderPlan = {
  steps: FolderStep[];
  destinations: number[];
};

export function collectionPath(root: string, folders: FolderSegment[]): string {
  return [root, ...folders.map(({ name }) => name.trim())].join(" / ");
}

/** The selected collection is step zero. Every other step follows its parent. */
export function planFolders(
  root: string,
  items: { folders?: FolderSegment[] }[]
): FolderPlan {
  const steps: FolderStep[] = [{ name: root, parent: -1, path: root }];
  const byPath = new Map<string, { index: number; folderId: string }>();
  const destinations = items.map(({ folders }) => {
    if (!Array.isArray(folders))
      throw new Error("Reopen the bookmark picker to load folder information.");
    let parent = 0;
    for (const folder of folders) {
      if (
        !folder ||
        typeof folder.name !== "string" ||
        typeof folder.id !== "string" ||
        !folder.id
      )
        throw new Error("Invalid bookmark folder information.");
      const name = folder.name.trim();
      if (!name || name.length > 2048)
        throw new Error(
          "A selected bookmark folder has an invalid collection name."
        );
      const path = steps[parent].path + " / " + name;
      const key = JSON.stringify([parent, name]);
      const existing = byPath.get(key);
      if (existing) {
        if (existing.folderId !== folder.id)
          throw new Error(
            `Different bookmark folders would both map to “${path}”. Send those branches separately.`
          );
        parent = existing.index;
      } else {
        const index = steps.length;
        steps.push({ name, parent, path });
        byPath.set(key, { index, folderId: folder.id });
        parent = index;
      }
    }
    return parent;
  });
  return { steps, destinations };
}
