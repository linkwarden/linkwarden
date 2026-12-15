import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./s3Client", () => ({ default: null }));

import { createFile } from "./createFile";
import { createFolder } from "./createFolder";
import { fileExists } from "./fileExists";
import { moveFile } from "./moveFile";
import { readFile } from "./readFile";
import { removeFile } from "./removeFile";
import { removeFolder } from "./removeFolder";

// A throwaway repo, with the app running from apps/web like the web app and
// the worker (apps/worker) do
let repo: string;
let appDir: string;

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lw-storage-")));
  appDir = path.join(repo, "apps", "web");
  fs.mkdirSync(appDir, { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(appDir);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(repo, { recursive: true, force: true });
});

// Where local storage has always put a file
const expectedPath = (filePath: string) =>
  path.join(appDir, "../..", process.env.STORAGE_FOLDER || "data", filePath);

const insideRepo = (file: string) =>
  file === repo || file.startsWith(repo + path.sep);

describe("local storage paths", () => {
  const storageFolders = [
    undefined,
    "",
    "storage",
    "nested/storage/",
    "./storage/../files",
    // path.join doesn't start over at an absolute part, so this lands under
    // the repo too
    "/srv/linkwarden",
  ];

  const filePaths = [
    "archives/1/2.pdf",
    "/archives/1/3.png",
    "archives//1/./4_readability.json",
    "archives/1/../2/5.html",
    "uploads/avatar/7.jpg",
    "../next-to-storage.txt",
  ];

  for (const storageFolder of storageFolders) {
    for (const filePath of filePaths) {
      it(`writes, finds, reads and removes "${filePath}" with STORAGE_FOLDER=${JSON.stringify(
        storageFolder
      )} in the same place`, async () => {
        if (storageFolder === undefined) delete process.env.STORAGE_FOLDER;
        else vi.stubEnv("STORAGE_FOLDER", storageFolder);

        const target = expectedPath(filePath);
        expect(insideRepo(target)).toBe(true);

        expect(await createFile({ filePath, data: "hello" })).toBe(true);
        expect(fs.readFileSync(target, "utf8")).toBe("hello");

        expect(await fileExists(filePath)).toBe(true);

        const read = await readFile(filePath);
        expect(read.status).toBe(200);
        expect(String(read.file)).toBe("hello");

        await removeFile({ filePath });
        await vi.waitFor(() => expect(fs.existsSync(target)).toBe(false));
        expect(await fileExists(filePath)).toBe(false);
      });
    }
  }

  it("writes base64 data to the same place", async () => {
    await createFile({
      filePath: "archives/9/1.png",
      data: Buffer.from([1, 2, 3]).toString("base64"),
      isBase64: true,
    });

    expect(
      Array.from(fs.readFileSync(expectedPath("archives/9/1.png")))
    ).toEqual([1, 2, 3]);
  });

  it("creates and removes folders in the same place", async () => {
    vi.stubEnv("STORAGE_FOLDER", "files");

    createFolder({ filePath: "archives/3" });
    expect(fs.statSync(expectedPath("archives/3")).isDirectory()).toBe(true);

    await createFile({ filePath: "archives/3/1.pdf", data: "x" });
    await removeFolder({ filePath: "archives/3" });

    expect(fs.existsSync(expectedPath("archives/3"))).toBe(false);
    expect(fs.existsSync(expectedPath("archives"))).toBe(true);
  });

  it("creates the storage folder itself for an empty path", async () => {
    createFolder({ filePath: "" });

    expect(fs.statSync(path.join(repo, "data")).isDirectory()).toBe(true);
    expect(await fileExists("")).toBe(true);
  });

  it("moves files within the same storage folder", async () => {
    vi.stubEnv("STORAGE_FOLDER", "/srv/linkwarden");
    createFolder({ filePath: "archives/2" });
    await createFile({ filePath: "archives/1/6.pdf", data: "moved" });

    await moveFile("archives/1/6.pdf", "archives/2/6.pdf");

    // moveFile renames in the background
    await vi.waitFor(() =>
      expect(fs.readFileSync(expectedPath("archives/2/6.pdf"), "utf8")).toBe(
        "moved"
      )
    );
    expect(fs.existsSync(expectedPath("archives/1/6.pdf"))).toBe(false);
  });

  it("leaves a file in place when the folder it's moved to doesn't exist", async () => {
    await createFile({ filePath: "archives/1/7.pdf", data: "stays" });

    await moveFile("archives/1/7.pdf", "archives/8/7.pdf");

    await vi.waitFor(() =>
      expect(console.log).toHaveBeenCalledWith(
        "Error copying file:",
        expect.objectContaining({ code: "ENOENT" })
      )
    );
    expect(fs.readFileSync(expectedPath("archives/1/7.pdf"), "utf8")).toBe(
      "stays"
    );
  });

  it("answers for missing files without touching anything else", async () => {
    fs.mkdirSync(path.join(repo, "data"), { recursive: true });
    fs.writeFileSync(path.join(repo, "keep.txt"), "keep");

    expect(await fileExists("archives/1/404.pdf")).toBe(false);
    expect(await readFile("archives/1/404.pdf")).toMatchObject({
      status: 404,
      file: "File not found.",
    });

    await removeFile({ filePath: "archives/1/404.pdf" });
    await removeFolder({ filePath: "archives/404" });
    await moveFile("archives/1/404.pdf", "archives/2/404.pdf");

    expect(fs.readdirSync(repo).sort()).toEqual(["apps", "data", "keep.txt"]);
    expect(fs.readdirSync(path.join(repo, "data"))).toEqual([]);
  });

  it("follows the working directory at call time, not when the module loaded", async () => {
    const otherApp = path.join(repo, "other", "apps", "worker");
    fs.mkdirSync(otherApp, { recursive: true });
    vi.mocked(process.cwd).mockReturnValue(otherApp);

    await createFile({ filePath: "archives/1/1.pdf", data: "worker" });

    expect(
      fs.readFileSync(path.join(repo, "other", "data/archives/1/1.pdf"), "utf8")
    ).toBe("worker");
  });

  it("reads STORAGE_FOLDER at call time, not when the module loaded", async () => {
    vi.stubEnv("STORAGE_FOLDER", "first");
    await createFile({ filePath: "a.txt", data: "1" });
    vi.stubEnv("STORAGE_FOLDER", "second");
    await createFile({ filePath: "a.txt", data: "2" });

    expect(fs.readFileSync(path.join(repo, "first/a.txt"), "utf8")).toBe("1");
    expect(fs.readFileSync(path.join(repo, "second/a.txt"), "utf8")).toBe("2");
  });
});
