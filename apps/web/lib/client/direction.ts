// Locales written right to left. The app sets `dir` on <html> from this list,
// and the Radix and vaul wrappers use it to mirror their physical sides.
export const rtlLocales = ["ar"];

export type Direction = "ltr" | "rtl";

export function getLocaleDirection(locale?: string | null): Direction {
  if (!locale) return "ltr";
  return rtlLocales.includes(locale.split("-")[0]) ? "rtl" : "ltr";
}

// Radix and vaul take physical sides, so a "right" panel in a left-to-right
// layout has to open on the left in a right-to-left one.
export function mirrorSide<T extends string | undefined>(
  side: T,
  direction: Direction
): T {
  if (direction !== "rtl") return side;
  if (side === "left") return "right" as T;
  if (side === "right") return "left" as T;
  return side;
}
