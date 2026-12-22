import { Readable } from "stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sent: [] as { name: string; input: any }[],
  fsCalls: [] as string[],
}));

vi.mock("./s3Client", () => ({
  default: {
    send: async (cmd: any) => {
      h.sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === "GetObjectCommand")
        return { Body: Readable.from([Buffer.from("body")]) };
      if (cmd.constructor.name === "ListObjectsCommand")
        return { Contents: [] };
      return {};
    },
    copyObject: (params: any, cb: (e: unknown) => void) => {
      h.sent.push({ name: "copyObject", input: params });
      cb(null);
    },
  },
}));
vi.mock("fs", async (orig) => {
  const actual: any = await orig();
  const trap = new Proxy(actual, {
    get(t, k) {
      const v = t[k];
      if (typeof v === "function")
        return (...a: unknown[]) => {
          h.fsCalls.push(String(k));
          return v(...a);
        };
      return v;
    },
  });
  return { default: trap, ...actual, promises: actual.promises };
});

import { createFile } from "./createFile";
import { createFolder } from "./createFolder";
import { fileExists } from "./fileExists";
import { moveFile } from "./moveFile";
import { readFile } from "./readFile";
import { removeFile } from "./removeFile";
import { removeFolder } from "./removeFolder";

beforeEach(() => {
  h.sent.length = 0;
  h.fsCalls.length = 0;
  process.env.SPACES_BUCKET_NAME = "bucket";
  // In S3 mode no local path may be computed at all
  vi.spyOn(process, "cwd").mockImplementation(() => {
    throw new Error("cwd read in S3 mode");
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SPACES_BUCKET_NAME;
});

it("S3 mode never builds a local path and keys are the raw filePath", async () => {
  const fp = "../archives//1/./2.pdf";
  expect(await createFile({ filePath: fp, data: "x" })).toBe(true);
  createFolder({ filePath: fp });
  expect(await fileExists(fp)).toBe(true);
  expect((await readFile(fp)).status).toBe(200);
  await removeFile({ filePath: fp });
  await removeFolder({ filePath: fp });
  await moveFile(fp, "b");
  expect(h.fsCalls).toEqual([]);
  expect(h.sent.map((s) => [s.name, s.input.Key ?? s.input.Prefix])).toEqual([
    ["PutObjectCommand", fp],
    ["HeadObjectCommand", fp],
    ["HeadObjectCommand", fp],
    ["GetObjectCommand", fp],
    ["DeleteObjectCommand", fp],
    ["ListObjectsCommand", fp + "/"],
    ["copyObject", "b"],
    ["DeleteObjectCommand", fp],
  ]);
});
