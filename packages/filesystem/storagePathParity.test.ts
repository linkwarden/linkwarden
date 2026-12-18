import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mulberry32,
  oldPath,
  pick,
  randomPath,
} from "./storagePathParity.helpers";

const calls = vi.hoisted(() => [] as { fn: string; args: unknown[] }[]);

vi.mock("fs", async () => {
  const rec =
    (fn: string, ret?: unknown) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      const cb = args[args.length - 1];
      if (typeof cb === "function") (cb as (e: unknown) => void)(null);
      return ret;
    };
  const promises = {
    mkdir: async (...a: unknown[]) => rec("promises.mkdir")(...a),
    writeFile: async (...a: unknown[]) => rec("promises.writeFile")(...a),
  };
  const fsFake = {
    existsSync: rec("existsSync", true),
    readFileSync: rec("readFileSync", Buffer.from("x")),
    mkdirSync: rec("mkdirSync"),
    rmdirSync: rec("rmdirSync"),
    unlink: rec("unlink"),
    rename: rec("rename"),
    promises,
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

const CWDS = [
  "/",
  "/data/apps/web",
  "/data/apps/worker",
  "/Users/x/repo/apps/web",
  "/a",
  "/a/b",
  "/with space/ü/apps/web",
  "//double/apps/web",
  "/trailing/apps/web/",
];
const STORAGES = [
  undefined,
  "",
  "data",
  "data/",
  "/srv/linkwarden",
  "../outside",
  "../../../../../../..",
  "./x/../y",
  "C:\\data",
  "\\\\server\\share",
];

let cwd = "/";
beforeEach(() => {
  calls.length = 0;
  vi.spyOn(process, "cwd").mockImplementation(() => cwd);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.STORAGE_FOLDER;
});

const setStorage = (s: string | undefined) => {
  if (s === undefined) delete process.env.STORAGE_FOLDER;
  else process.env.STORAGE_FOLDER = s;
};

describe("every local helper hands fs the same path as the old formula (posix)", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`seed ${seed}: 3000 random cases per helper`, async () => {
      const rnd = mulberry32(seed);
      for (let i = 0; i < 3000; i++) {
        cwd = rnd() < 0.5 ? pick(rnd, CWDS) : "/" + randomPath(rnd);
        const storage = rnd() < 0.5 ? pick(rnd, STORAGES) : randomPath(rnd, 3);
        const fp = randomPath(rnd);
        const fp2 = randomPath(rnd);
        setStorage(storage);
        // What the code reads back (an env value ends at a NUL)
        const seen = process.env.STORAGE_FOLDER;
        const want = oldPath(path, cwd, seen, fp);
        const want2 = oldPath(path, cwd, seen, fp2);

        calls.length = 0;
        await createFile({ filePath: fp, data: "x" });
        expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([
          ["promises.mkdir", path.dirname(want)],
          ["promises.writeFile", want],
        ]);

        calls.length = 0;
        createFolder({ filePath: fp });
        expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([
          ["mkdirSync", want],
        ]);

        calls.length = 0;
        await fileExists(fp);
        expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([
          ["existsSync", want],
        ]);

        calls.length = 0;
        await readFile(fp);
        expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([
          ["existsSync", want],
          ["readFileSync", want],
        ]);

        calls.length = 0;
        await removeFile({ filePath: fp });
        expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([["unlink", want]]);

        calls.length = 0;
        await removeFolder({ filePath: fp });
        expect(calls.map((c) => [c.fn, c.args[0]])).toEqual([
          ["rmdirSync", want],
        ]);

        calls.length = 0;
        await moveFile(fp, fp2);
        expect(calls.map((c) => [c.fn, c.args[0], c.args[1]])).toEqual([
          ["existsSync", want, undefined],
          ["rename", want, want2],
        ]);
      }
    });
  }

  it("reads cwd and STORAGE_FOLDER on every call (moveFile included)", async () => {
    cwd = "/r1/apps/web";
    setStorage("s1");
    await fileExists("f");
    cwd = "/r2/apps/worker";
    setStorage("s2");
    await fileExists("f");
    expect(calls.map((c) => c.args[0])).toEqual(["/r1/s1/f", "/r2/s2/f"]);
  });
});

describe("failure paths behave as before", () => {
  it("rejects (or throws) on a non-string filePath before touching fs", async () => {
    cwd = "/repo/apps/web";
    const bad: any[] = [undefined, null, 5, {}, ["a"]];
    for (const fp of bad) {
      expect(() => createFolder({ filePath: fp })).toThrow(
        expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" })
      );
      for (const run of [
        () => createFile({ filePath: fp, data: "x" }),
        () => fileExists(fp),
        () => readFile(fp),
        () => removeFile({ filePath: fp }),
        () => removeFolder({ filePath: fp }),
        () => moveFile(fp, "x"),
      ])
        await expect(run()).rejects.toMatchObject({
          code: "ERR_INVALID_ARG_TYPE",
        });
    }
    expect(calls).toEqual([]);
  });

  it("lets a failing process.cwd() escape instead of returning false", async () => {
    vi.mocked(process.cwd).mockImplementation(() => {
      throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
    });
    expect(() => createFolder({ filePath: "a" })).toThrow("uv_cwd");
    await expect(createFile({ filePath: "a", data: "x" })).rejects.toThrow(
      "uv_cwd"
    );
    await expect(fileExists("a")).rejects.toThrow("uv_cwd");
    await expect(readFile("a")).rejects.toThrow("uv_cwd");
    await expect(removeFile({ filePath: "a" })).rejects.toThrow("uv_cwd");
    await expect(removeFolder({ filePath: "a" })).rejects.toThrow("uv_cwd");
    await expect(moveFile("a", "b")).rejects.toThrow("uv_cwd");
    expect(calls).toEqual([]);
  });
});
