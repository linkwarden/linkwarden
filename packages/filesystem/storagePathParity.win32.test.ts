import nodePath from "path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  mulberry32,
  oldPath,
  pick,
  randomPath,
} from "./storagePathParity.helpers";

const calls = vi.hoisted(() => [] as { fn: string; args: unknown[] }[]);

vi.mock("path", async () => {
  const actual = await vi.importActual<typeof import("path")>("path");
  return { default: actual.win32, ...actual.win32 };
});
vi.mock("fs", async () => {
  const rec =
    (fn: string, ret?: unknown) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      const cb = args[args.length - 1];
      if (typeof cb === "function") (cb as (e: unknown) => void)(null);
      return ret;
    };
  const fsFake = {
    existsSync: rec("existsSync", true),
    readFileSync: rec("readFileSync", Buffer.from("x")),
    mkdirSync: rec("mkdirSync"),
    rmdirSync: rec("rmdirSync"),
    unlink: rec("unlink"),
    rename: rec("rename"),
    promises: {
      mkdir: async (...a: unknown[]) => rec("promises.mkdir")(...a),
      writeFile: async (...a: unknown[]) => rec("promises.writeFile")(...a),
    },
  };
  return { default: fsFake, ...fsFake };
});
vi.mock("./s3Client", () => ({ default: null }));

import { createFile } from "./createFile";
import { createFolder } from "./createFolder";
import { fileExists } from "./fileExists";
import { moveFile } from "./moveFile";
import { readFile } from "./readFile";
import { removeFile } from "./removeFile";
import { removeFolder } from "./removeFolder";

const w = nodePath.win32;
const CWDS = [
  "C:\\",
  "C:\\repo\\apps\\web",
  "c:\\Repo\\apps\\worker",
  "\\\\server\\share\\apps\\web",
  "\\\\server\\share",
  "\\\\?\\C:\\repo\\apps\\web",
  "D:\\a",
  "C:\\with space\\ü\\apps\\web\\",
];
const STORAGES = [
  undefined,
  "",
  "data",
  "C:\\data",
  "D:\\x",
  "\\\\s\\h",
  "..\\..\\..\\..",
  "/srv/x",
];

let cwd = "C:\\";
beforeEach(() => {
  calls.length = 0;
  vi.spyOn(process, "cwd").mockImplementation(() => cwd);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.STORAGE_FOLDER;
});

for (const seed of [11, 12, 13]) {
  it(`win32 seed ${seed}: helpers hand fs the old formula's path`, async () => {
    const rnd = mulberry32(seed);
    for (let i = 0; i < 3000; i++) {
      cwd = rnd() < 0.6 ? pick(rnd, CWDS) : "C:\\" + randomPath(rnd);
      const storage = rnd() < 0.5 ? pick(rnd, STORAGES) : randomPath(rnd, 3);
      if (storage === undefined) delete process.env.STORAGE_FOLDER;
      else process.env.STORAGE_FOLDER = storage;
      const fp = randomPath(rnd);
      const fp2 = randomPath(rnd);
      const seen = process.env.STORAGE_FOLDER;
      const want = oldPath(w, cwd, seen, fp);
      const want2 = oldPath(w, cwd, seen, fp2);
      // Newer Node lets ".." climb past the drive of a "\\\\?\\C:\\" path. What's
      // left names no folder, and joining nothing to it drops a backslash.
      if ([want, want2].includes("\\\\?\\")) continue;

      calls.length = 0;
      await createFile({ filePath: fp, data: "x" });
      createFolder({ filePath: fp });
      await fileExists(fp);
      await readFile(fp);
      await removeFile({ filePath: fp });
      await removeFolder({ filePath: fp });
      await moveFile(fp, fp2);
      expect(
        calls.map((c) => [
          c.fn,
          c.args[0],
          c.fn === "rename" ? c.args[1] : null,
        ])
      ).toEqual([
        ["promises.mkdir", w.dirname(want), null],
        ["promises.writeFile", want, null],
        ["mkdirSync", want, null],
        ["existsSync", want, null],
        ["existsSync", want, null],
        ["readFileSync", want, null],
        ["unlink", want, null],
        ["rmdirSync", want, null],
        ["existsSync", want, null],
        ["rename", want, want2],
      ]);
    }
  });
}
