import path from "path";

// Local storage lives in STORAGE_FOLDER under the repo (the web app and the
// worker run from apps/web and apps/worker). Join the file name to what this
// returns instead of building the whole path in one path.join: next build's
// file tracing reads path.join(process.cwd(), "../..", <unknown>, <unknown>)
// as "any file in the repo" and searches all of them, node_modules and other
// checkouts included, which runs it out of memory on a large repo.
export function storageFolder() {
  return path.join(
    process.cwd(),
    "../..",
    process.env.STORAGE_FOLDER || "data"
  );
}
