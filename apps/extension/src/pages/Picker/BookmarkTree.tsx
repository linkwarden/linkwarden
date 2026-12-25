import type { ReactNode } from "react";
import type {
  BookmarkLink,
  BookmarkNode,
  BookmarkPickerData,
} from "../../@/lib/pickerData";
import type { LinkId } from "../../@/lib/linkSelection";

export function BookmarkTree({
  data,
  search,
  selected,
  toggle,
  renderLink,
}: {
  data: BookmarkPickerData;
  search: string;
  selected: Set<LinkId>;
  toggle: (ids: string[], checked: boolean) => void;
  renderLink: (link: BookmarkLink) => ReactNode;
}) {
  const links = new Map(data.bookmarks.map((link) => [link.id, link]));

  function visit(node: BookmarkNode): { ids: string[]; view?: ReactNode } {
    if (node.kind === "link") {
      const link = links.get(node.representativeId);
      if (!link) return { ids: [] };
      return {
        ids: [link.id],
        view:
          node.id === link.id && link.searchText.includes(search)
            ? renderLink(link)
            : undefined,
      };
    }

    const children = node.children.map(visit);
    const ids = [...new Set(children.flatMap((child) => child.ids))];
    const showDuplicateNote =
      (!search || node.path.toLowerCase().includes(search)) &&
      node.children.some(
        (child) => child.kind === "link" && child.id !== child.representativeId
      );
    if (!children.some((child) => child.view) && !showDuplicateNote)
      return { ids };
    return {
      ids,
      view: (
        <section className="bookmark-folder" key={node.id}>
          <label className="group-heading">
            <input
              type="checkbox"
              checked={ids.every((id) => selected.has(id))}
              onChange={(event) => toggle(ids, event.target.checked)}
            />
            <strong title={node.path}>{node.name}</strong>
            <span>
              {ids.length} {ids.length === 1 ? "bookmark" : "bookmarks"}
            </span>
          </label>
          {children.map((child) => child.view)}
          {showDuplicateNote && (
            <p className="duplicate-note">
              Some duplicate bookmarks are shown in another folder.
            </p>
          )}
        </section>
      ),
    };
  }

  const views = data.tree.map((node) => visit(node).view);
  return views.some(Boolean) ? (
    <div className="window bookmark-folders">{views}</div>
  ) : (
    <p>
      {data.bookmarks.length
        ? "No bookmarks match your search."
        : "No bookmarks available."}
    </p>
  );
}
