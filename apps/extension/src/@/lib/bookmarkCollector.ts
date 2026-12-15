import { bookmarkableUrl } from "./bookmarkableUrl";
import type { FolderSegment } from "./folderPlan";
import { linksByUrl, usableFaviconUrl } from "./linkSelection";
import type {
  BookmarkLink,
  BookmarkNode,
  BookmarkPickerData,
} from "./pickerData";

// Firefox Places root GUIDs are stable across locales and also used by Waterfox.
const browserRoots = new Set([
  "menu________",
  "toolbar_____",
  "unfiled_____",
  "mobile______",
]);

function faviconLookup(tabs: chrome.tabs.Tab[]) {
  const exact = new Map<string, string>();
  const origins = new Map<string, string>();
  for (const tab of tabs) {
    if (tab.incognito) continue;
    const url = bookmarkableUrl(tab.url);
    const icon = usableFaviconUrl(tab.favIconUrl);
    if (!url || !icon) continue;
    const origin = new URL(url).origin;
    if (!exact.has(url)) exact.set(url, icon);
    if (!origins.has(origin)) origins.set(origin, icon);
  }
  return (url: string) => exact.get(url) ?? origins.get(new URL(url).origin);
}

export function createBookmarkSnapshot(
  roots: chrome.bookmarks.BookmarkTreeNode[],
  clickedId: string,
  tabs: chrome.tabs.Tab[]
): BookmarkPickerData {
  const links: BookmarkLink[] = [];
  const selected = new Set<string>();
  function visit(
    node: chrome.bookmarks.BookmarkTreeNode,
    folderPath: string,
    folders: FolderSegment[],
    parentSelected: boolean
  ): BookmarkNode[] {
    const isSelected = parentSelected || node.id === clickedId;
    if (node.children) {
      const name = node.title || "Unnamed folder";
      const path = [folderPath, name].filter(Boolean).join(" / ");
      const nextFolders = browserRoots.has(node.id)
        ? folders
        : [...folders, { id: node.id, name }];
      const children = node.children.flatMap((child) =>
        visit(child, path, nextFolders, isSelected)
      );
      return children.length
        ? [{ kind: "folder", id: node.id, name, path, children }]
        : [];
    }
    const url = bookmarkableUrl(node.url);
    if (!url) return [];
    links.push({
      id: node.id,
      title: node.title,
      url,
      folderPath,
      folders,
      searchText: [node.title, node.url, folderPath].join(" ").toLowerCase(),
    });
    if (isSelected) selected.add(node.id);
    return [{ kind: "link", id: node.id, representativeId: node.id }];
  }

  const tree = roots.flatMap(
    (root) =>
      root.children?.flatMap((child) =>
        visit(child, "", [], root.id === clickedId)
      ) ?? []
  );
  const findIcon = faviconLookup(tabs);
  const iconIndices = new Map<string, number>();
  const chosen = new Map<string, BookmarkLink>();
  const representatives = new Map<string, string>();
  for (const matches of linksByUrl(links).values()) {
    const own = matches.find((link) => selected.has(link.id)) ?? matches[0];
    const icon = findIcon(own.url);
    if (icon && !iconIndices.has(icon)) iconIndices.set(icon, iconIndices.size);
    chosen.set(own.id, {
      ...own,
      duplicate: matches.length > 1,
      searchText: matches.map((link) => link.searchText).join("\n"),
      faviconIndex: icon ? iconIndices.get(icon) : undefined,
    });
    for (const link of matches) representatives.set(link.id, own.id);
  }

  function resolve(node: BookmarkNode): BookmarkNode {
    if (node.kind === "folder")
      return { ...node, children: node.children.map(resolve) };
    return {
      ...node,
      representativeId: representatives.get(node.id) ?? node.id,
    };
  }

  return {
    kind: "bookmarks",
    bookmarks: links.flatMap(({ id }) => {
      const link = chosen.get(id);
      return link ? [link] : [];
    }),
    tree: tree.map(resolve),
    favicons: [...iconIndices.keys()],
    selectedIds: [
      ...new Set([...selected].map((id) => representatives.get(id) ?? id)),
    ],
  };
}
