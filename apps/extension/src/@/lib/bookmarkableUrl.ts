/** Return the URL to save while leaving the tab's displayed URL unchanged. */
export function bookmarkableUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const original = new URL(raw);
    const candidate =
      original.protocol === "about:" && original.pathname === "reader"
        ? original.searchParams.get("url")
        : raw;
    if (!candidate) return null;
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? candidate
      : null;
  } catch {
    return null;
  }
}
