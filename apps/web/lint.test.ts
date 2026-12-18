// @ts-expect-error ESLint 8 ships no types
import { ESLint } from "eslint";
import { expect, it } from "vitest";

// Lints the folders next build lints (Next's defaults) the way it does, where
// only errors fail, so this fails whenever the build would
it("has no ESLint errors in what next build lints", async () => {
  const eslint = new ESLint({
    cwd: __dirname,
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    errorOnUnmatchedPattern: false,
  });

  const results = await eslint.lintFiles([
    "app",
    "pages",
    "components",
    "lib",
    "src",
  ]);
  const formatter = await eslint.loadFormatter("stylish");

  expect(await formatter.format(ESLint.getErrorResults(results))).toBe("");
}, 60_000);
