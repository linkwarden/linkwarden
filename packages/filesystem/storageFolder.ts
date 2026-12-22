import path from "path";

// Local storage lives in STORAGE_FOLDER under the repo (the web app and the
// worker run from apps/web and apps/worker). Always join file names to the
// result of this call. next build's file tracing follows paths built from
// process.cwd() through path calls and variables, but not through a function's
// return value, and a path it can only partly work out (the repo, then
// unknowns) makes it search every file in the repo, node_modules and other
// checkouts included, which runs it out of memory on a large repo.
export function storageFolder() {
  return path.join(
    process.cwd(),
    "../..",
    process.env.STORAGE_FOLDER || "data"
  );
}
