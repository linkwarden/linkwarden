import { bookmarkableUrl } from "./bookmarkableUrl";

export type LinkId = number | string;

export interface PickerLink<Id extends LinkId = LinkId> {
  id: Id;
  title: string | undefined;
  url: string | undefined;
  duplicate?: boolean;
}

export function deduplicationKey(raw: string | undefined): string | null {
  const url = bookmarkableUrl(raw);
  if (!url) return null;
  const separator = url.search(/[?#]/);
  const path = separator < 0 ? url : url.slice(0, separator);
  const suffix = separator < 0 ? "" : url.slice(separator);
  return (path.endsWith("/") ? path.slice(0, -1) : path) + suffix;
}

export function linksByUrl<T extends Pick<PickerLink, "url">>(
  links: T[]
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const link of links) {
    const key = deduplicationKey(link.url);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(link);
    else groups.set(key, [link]);
  }
  return groups;
}

export function usableFaviconUrl(url: string | undefined): string | undefined {
  // Limit embedded image data kept in the picker snapshot.
  return url && url.length <= 8192 && /^(https?:|data:image\/)/i.test(url)
    ? url
    : undefined;
}
