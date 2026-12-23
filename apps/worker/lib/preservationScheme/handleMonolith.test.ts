import { promises as fs } from "fs";
import os from "os";
import path from "path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { createFile } from "@linkwarden/filesystem";
import { prisma } from "@linkwarden/prisma";
import sanitizeHtmlForMonolith from "./sanitizeHtmlForMonolith";
import handleMonolith from "./handleMonolith";

vi.mock("@linkwarden/filesystem", () => ({ createFile: vi.fn() }));
vi.mock("@linkwarden/prisma", () => ({
  prisma: { link: { update: vi.fn() } },
}));
vi.mock("./sanitizeHtmlForMonolith", () => ({ default: vi.fn() }));
vi.mock("../ssrfProxy", () => ({
  getSsrfProxyUrl: vi.fn(async () => "http://127.0.0.1:9"),
}));

// A stand-in for the monolith binary, put first on PATH. FAKE_MONOLITH picks
// how it behaves, and it writes "ran" plus its TMPDIR to FAKE_MONOLITH_LOG.
const FAKE_MONOLITH = `#!/bin/sh
printf 'ran %s\\n' "$TMPDIR" >> "$FAKE_MONOLITH_LOG"
case "$FAKE_MONOLITH" in
  hang) exec sleep 30 ;;
  fail) exit 1 ;;
  quit) exit 0 ;;
  partial) printf '<html>partial</html>'; exit 0 ;;
  stall) printf '<html>cut o'; echo wrote >> "$FAKE_MONOLITH_LOG"; exec sleep 30 ;;
  killed) printf '<html>cut o'; kill -KILL $$ ;;
  env) cat > /dev/null; printf '%s|%s|%s' "$HTTPS_PROXY" "$TMPDIR" "$*" ;;
  *) exec cat ;;
esac
`;

const BIG_PAGE = `<html><body>${"x".repeat(8 * 1024 * 1024)}</body></html>`;

const link = {
  id: 42,
  collectionId: 7,
  url: "https://example.com/page",
} as any;

let binDir: string;
let logFile: string;
let uncaught: Mock<(error: Error) => void>;

const runs = async () => {
  const log = await fs.readFile(logFile, "utf8").catch(() => "");
  return log.split("\n").filter(Boolean);
};

// Lets an EPIPE from a write that was still going surface before checking
const settle = () => new Promise((r) => setTimeout(r, 300));

beforeAll(async () => {
  binDir = await fs.mkdtemp(path.join(os.tmpdir(), "fake-monolith-"));
  await fs.writeFile(path.join(binDir, "monolith"), FAKE_MONOLITH, {
    mode: 0o755,
  });
});

afterAll(async () => {
  await fs.rm(binDir, { recursive: true, force: true });
});

beforeEach(async () => {
  logFile = path.join(binDir, `log-${Math.random()}`);
  vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH}`);
  vi.stubEnv("FAKE_MONOLITH_LOG", logFile);
  vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", "true");
  vi.stubEnv("MONOLITH_CUSTOM_OPTIONS", "");
  vi.stubEnv("MONOLITH_MAX_BUFFER", "");
  vi.mocked(sanitizeHtmlForMonolith).mockImplementation(async (html) => html);
  vi.mocked(createFile).mockResolvedValue(undefined as any);
  vi.mocked(prisma.link.update).mockResolvedValue({} as any);
  uncaught = vi.fn<(error: Error) => void>();
  process.on("uncaughtException", uncaught);
});

afterEach(() => {
  process.off("uncaughtException", uncaught);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// Records the temp dirs handleMonolith creates, calling `onCreate` first
const trackRunDirs = (onCreate = () => {}) => {
  const created: string[] = [];
  const mkdtemp = fs.mkdtemp.bind(fs);
  vi.spyOn(fs, "mkdtemp").mockImplementation((async (prefix: string) => {
    onCreate();
    const dir = await mkdtemp(prefix);
    created.push(dir);
    return dir;
  }) as typeof fs.mkdtemp);
  return created;
};

describe("handleMonolith", () => {
  it("saves monolith's output and points the link at it", async () => {
    await handleMonolith(link, "<html>hi</html>", new AbortController().signal);

    expect(createFile).toHaveBeenCalledWith({
      data: Buffer.from("<html>hi</html>"),
      filePath: "archives/7/42.html",
    });
    expect(prisma.link.update).toHaveBeenCalledWith({
      where: { id: 42 },
      data: { monolith: "archives/7/42.html" },
    });
  });

  it("hands a large page to monolith in full", async () => {
    await handleMonolith(link, BIG_PAGE, new AbortController().signal);

    const { data } = vi.mocked(createFile).mock.calls[0][0] as any;
    expect(data.length).toBe(Buffer.byteLength(BIG_PAGE));
    expect(data.equals(Buffer.from(BIG_PAGE))).toBe(true);
  });

  it("doesn't crash the worker when the timeout kills monolith while the page is still being written", async () => {
    vi.stubEnv("FAKE_MONOLITH", "hang");
    const controller = new AbortController();

    const result = handleMonolith(link, BIG_PAGE, controller.signal);
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1), {
      timeout: 5000,
    });
    controller.abort();

    await expect(result).rejects.toThrow(/abort/i);
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
    expect(prisma.link.update).not.toHaveBeenCalled();
  });

  it("doesn't crash the worker or run monolith when the timeout fired while the page was being prepared", async () => {
    const controller = new AbortController();
    vi.mocked(sanitizeHtmlForMonolith).mockImplementation(async (html) => {
      controller.abort();
      return html;
    });

    await handleMonolith(link, BIG_PAGE, controller.signal).catch(() => {});
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(await runs()).toEqual([]);
    expect(createFile).not.toHaveBeenCalled();
    expect(prisma.link.update).not.toHaveBeenCalled();
  });

  it("doesn't crash the worker when it's handed a signal that already timed out", async () => {
    const controller = new AbortController();
    controller.abort();

    await handleMonolith(link, BIG_PAGE, controller.signal).catch(() => {});
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(await runs()).toEqual([]);
    expect(createFile).not.toHaveBeenCalled();
  });

  it("doesn't crash the worker when monolith fails before reading the page", async () => {
    vi.stubEnv("FAKE_MONOLITH", "fail");

    await expect(
      handleMonolith(link, BIG_PAGE, new AbortController().signal)
    ).rejects.toThrow("Monolith exited with code 1");
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
  });

  it("doesn't crash the worker when monolith quits without reading the page or writing anything", async () => {
    vi.stubEnv("FAKE_MONOLITH", "quit");

    await expect(
      handleMonolith(link, BIG_PAGE, new AbortController().signal)
    ).rejects.toThrow("Monolith produced an empty file");
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
  });

  it("doesn't crash the worker when monolith writes its output without reading the page", async () => {
    vi.stubEnv("FAKE_MONOLITH", "partial");

    await handleMonolith(link, BIG_PAGE, new AbortController().signal).catch(
      () => {}
    );
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
  });

  it("doesn't save the part of the page monolith had written when the timeout killed it", async () => {
    vi.stubEnv("FAKE_MONOLITH", "stall");
    const controller = new AbortController();

    const result = handleMonolith(link, "<html>hi</html>", controller.signal);
    await vi.waitFor(async () => expect(await runs()).toContain("wrote"), {
      timeout: 5000,
    });
    controller.abort();

    await expect(result).rejects.toThrow(/abort/i);
    await settle();

    expect(createFile).not.toHaveBeenCalled();
    expect(prisma.link.update).not.toHaveBeenCalled();
  });

  it("doesn't save the part of the page monolith had written when something else killed it, like running out of memory", async () => {
    vi.stubEnv("FAKE_MONOLITH", "killed");

    await expect(
      handleMonolith(link, "<html>hi</html>", new AbortController().signal)
    ).rejects.toThrow("Monolith exited with SIGKILL");

    expect(createFile).not.toHaveBeenCalled();
    expect(prisma.link.update).not.toHaveBeenCalled();
  });

  it("refuses output over MONOLITH_MAX_BUFFER", async () => {
    vi.stubEnv("MONOLITH_MAX_BUFFER", "1");

    await expect(
      handleMonolith(link, BIG_PAGE, new AbortController().signal)
    ).rejects.toThrow("Monolith output exceeded buffer limit");
    expect(createFile).not.toHaveBeenCalled();
  });

  it("sends monolith through the SSRF proxy with its own temp dir, and removes that dir after", async () => {
    vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", "");
    vi.stubEnv("FAKE_MONOLITH", "env");

    await handleMonolith(link, "<html>hi</html>", new AbortController().signal);

    const { data } = vi.mocked(createFile).mock.calls[0][0] as any;
    const [proxy, tmpDir, args] = data.toString().split("|");
    expect(proxy).toBe("http://127.0.0.1:9");
    expect(tmpDir).toContain(path.join("linkwarden-monolith", "run-"));
    expect(args).toBe("- -I -b https://example.com/page -j -F -q -o -");
    await expect(fs.stat(tmpDir)).rejects.toThrow();
  });

  it("removes its temp dir when the timeout kills monolith", async () => {
    vi.stubEnv("FAKE_MONOLITH", "hang");
    const controller = new AbortController();

    const result = handleMonolith(link, "<html>hi</html>", controller.signal);
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1), {
      timeout: 5000,
    });
    controller.abort();
    await result.catch(() => {});

    const tmpDir = (await runs())[0].slice("ran ".length);
    expect(tmpDir).toContain(path.join("linkwarden-monolith", "run-"));
    await expect(fs.stat(tmpDir)).rejects.toThrow();
  });
  it("doesn't crash the worker when the timeout fires just before monolith starts", async () => {
    const controller = new AbortController();
    trackRunDirs(() => controller.abort());

    await expect(
      handleMonolith(link, BIG_PAGE, controller.signal)
    ).rejects.toThrow(/abort/i);
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
    expect(prisma.link.update).not.toHaveBeenCalled();
  });

  it("rejects without crashing when monolith isn't installed, and removes its temp dir", async () => {
    vi.stubEnv("PATH", path.join(binDir, "missing"));
    const created = trackRunDirs();

    await expect(
      handleMonolith(link, BIG_PAGE, new AbortController().signal)
    ).rejects.toMatchObject({ code: "ENOENT" });
    await settle();

    expect(uncaught).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
    await expect(fs.stat(created[0])).rejects.toThrow();
  });

  it("doesn't crash the worker when several archives time out at once, and removes every temp dir", async () => {
    vi.stubEnv("FAKE_MONOLITH", "hang");
    const created = trackRunDirs();
    const controllers = Array.from({ length: 5 }, () => new AbortController());

    const results = controllers.map((controller) =>
      handleMonolith(link, BIG_PAGE, controller.signal).catch((e) => e.name)
    );
    await vi.waitFor(async () => expect(await runs()).toHaveLength(5), {
      timeout: 5000,
    });
    controllers.forEach((controller) => controller.abort());

    expect(await Promise.all(results)).toEqual(Array(5).fill("AbortError"));
    await settle();
    expect(uncaught).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
    for (const dir of created) await expect(fs.stat(dir)).rejects.toThrow();
  });

  it("still reports a page that couldn't be prepared after the timeout fired", async () => {
    const controller = new AbortController();
    vi.mocked(sanitizeHtmlForMonolith).mockImplementation(async () => {
      controller.abort();
      throw new Error("couldn't parse the page");
    });

    await expect(
      handleMonolith(link, BIG_PAGE, controller.signal)
    ).rejects.toThrow("couldn't parse the page");
  });
});
