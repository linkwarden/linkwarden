/**
 * Split whatever the user typed in the tag input into individual tag names.
 *
 * Commas separate tags, surrounding whitespace is dropped, empty entries are
 * ignored, and duplicates keep their first occurrence.
 */
export function parseTagNames(input: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];

  for (const part of input.split(",")) {
    const name = part.trim();

    if (!name || seen.has(name)) continue;

    seen.add(name);
    names.push(name);
  }

  return names;
}
