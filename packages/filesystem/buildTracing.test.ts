import fs from "fs";
import { createRequire } from "module";
import os from "os";
import path from "path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
// The tracer next build runs to list the files each server route may read
const { nodeFileTrace } = require("next/dist/compiled/@vercel/nft");
const ts = require("typescript");

// next build runs from apps/web, so a storage path the tracer can only partly
// work out from there turns into a search of every file in the repo: other
// checkouts, every node_modules and the data folder. On a large repo that
// runs next build out of memory.
let repo: string;

beforeAll(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lw-trace-")));

  const write = (file: string, content = "") => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  };

  write("apps/web/package.json", "{}");
  write("data/archives/1/1.pdf");
  write(".claude/worktrees/other/node_modules/pkg/index.js");
  write(".claude/worktrees/other/apps/web/page.tsx");
  write("notes.txt");
  write(
    "node_modules/@aws-sdk/client-s3/package.json",
    JSON.stringify({ name: "@aws-sdk/client-s3", main: "index.js" })
  );
  write("node_modules/@aws-sdk/client-s3/index.js", "module.exports = {};");

  // As the ES modules webpack hands the tracer
  for (const file of fs.readdirSync(__dirname)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;

    const { outputText } = ts.transpileModule(
      fs.readFileSync(path.join(__dirname, file), "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2020,
          esModuleInterop: true,
        },
      }
    );

    write(
      `packages/filesystem/${file.replace(/\.ts$/, ".mjs")}`,
      outputText.replace(/from "(\.\/[^"]+)"/g, 'from "$1.mjs"')
    );
  }
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

it("doesn't make next build trace files outside the package", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});

  const { fileList } = await nodeFileTrace(
    [path.join(repo, "packages/filesystem/index.mjs")],
    {
      base: repo,
      processCwd: path.join(repo, "apps/web"),
      mixedModules: true,
      log: true,
    }
  );

  const globs = log.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith("Globbing"));
  log.mockRestore();

  const traced = [...fileList] as string[];

  expect(traced).toContain("packages/filesystem/readFile.mjs");
  expect(
    traced.filter(
      (file) =>
        !file.startsWith("packages/filesystem/") &&
        !file.startsWith("node_modules/@aws-sdk/")
    )
  ).toEqual([]);
  expect(globs).toEqual([]);
});
