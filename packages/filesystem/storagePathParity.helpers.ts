import type { PlatformPath } from "path";

export const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const SEGMENTS = [
  "",
  ".",
  "..",
  "...",
  "a",
  "data",
  "archives",
  "1",
  "2.pdf",
  "x_readability.json",
  "/",
  "//",
  "\\",
  "C:",
  "C:\\",
  "c:",
  "D:x",
  "\\\\server\\share",
  "\\\\?\\C:\\",
  "\\\\.\\pipe",
  "con",
  "a b",
  "ü",
  "日本",
  "%2e%2e",
  "\u0000",
  "~",
  "$HOME",
  "a:b",
  " ",
  "..\\..",
  "../..",
  "/etc/passwd",
];
const SEPS = ["/", "\\", "//", "/./", "/../", ""];

export const randomPath = (rnd: () => number, maxParts = 5) => {
  const n = Math.floor(rnd() * (maxParts + 1));
  let out = rnd() < 0.15 ? SEPS[Math.floor(rnd() * SEPS.length)] : "";
  for (let i = 0; i < n; i++) {
    out += SEGMENTS[Math.floor(rnd() * SEGMENTS.length)];
    if (i < n - 1) out += SEPS[Math.floor(rnd() * SEPS.length)];
  }
  if (rnd() < 0.1) out += SEPS[Math.floor(rnd() * SEPS.length)];
  return out;
};

export const pick = <T>(rnd: () => number, list: T[]) =>
  list[Math.floor(rnd() * list.length)];

// How local storage paths have always been built, in one path.join. The
// helpers must keep handing fs exactly this path.
export const oldPath = (
  p: PlatformPath,
  cwd: string,
  storage: string | undefined,
  filePath: string
) => p.join(cwd, "../..", storage || "data", filePath);
