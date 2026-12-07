import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Browser } from "playwright";
import { prisma } from "@linkwarden/prisma";
import archiveHandler from "./archiveHandler";

// What the worker does with links that have no address, against a real
// database (DATABASE_URL). Files live in memory, and the browser throws if
// anything opens it.

const { files } = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock("@linkwarden/filesystem", () => ({
  createFolder: vi.fn(),
  createFile: vi.fn(async ({ filePath, data }) => {
    files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }),
  readFile: vi.fn(async (filePath: string) => {
    if (!files.has(filePath))
      return {
        file: "File not found.",
        contentType: "text/plain",
        status: 404,
      };
    return {
      file: files.get(filePath),
      contentType: filePath.endsWith(".html")
        ? "text/html"
        : filePath.endsWith(".json")
          ? "application/json"
          : "application/pdf",
      status: 200,
    };
  }),
  removeFiles: vi.fn(),
}));
vi.mock("./fetchHeaders", () => ({
  default: vi.fn(async () => new Headers({ "content-type": "text/html" })),
}));
vi.mock("./protectPageRequests", () => ({ default: vi.fn() }));
vi.mock("@linkwarden/lib/ssrf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@linkwarden/lib/ssrf")>()),
  assertUrlIsSafeForServerSideFetch: vi.fn(),
}));

const createdUserIds: number[] = [];

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const noBrowser = {
  newContext: vi.fn(async () => {
    throw new Error("The browser was opened");
  }),
} as unknown as Browser;

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL must be set to run these tests.");

  vi.stubEnv("NODE_ENV", "test");
  delete process.env.MEILI_HOST;
  delete process.env.DISABLE_BROWSER;
  delete process.env.DISABLE_PRESERVATION;
  delete process.env.TEXT_CONTENT_LIMIT;
  delete process.env.READABILITY_MAX_BUFFER;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("NODE_ENV", "test");
  vi.mocked(noBrowser.newContext).mockClear();
});

afterAll(async () => {
  for (const id of createdUserIds)
    await prisma.user.delete({ where: { id } }).catch(() => {});
  await prisma.$disconnect();
});

const createLink = async (
  data: Record<string, unknown>,
  owner: { readable?: boolean } = {},
  tags: { name: string; archiveAsReadable?: boolean }[] = []
) => {
  const user = await prisma.user.create({
    data: {
      username: `uploaded_html_${unique()}`,
      email: `uploaded_html_${unique()}@example.com`,
      archiveAsScreenshot: true,
      archiveAsMonolith: true,
      archiveAsPDF: true,
      archiveAsReadable: owner.readable ?? true,
      archiveAsWaybackMachine: false,
    },
  });
  createdUserIds.push(user.id);

  const collection = await prisma.collection.create({
    data: { name: "Uploaded html", ownerId: user.id, createdById: user.id },
  });

  const { id } = await prisma.link.create({
    data: {
      name: "Uploaded html",
      collectionId: collection.id,
      createdById: user.id,
      collectionOrder: 1,
      ...data,
      tags: {
        create: tags.map((tag) => ({
          ...tag,
          ownerId: user.id,
        })),
      },
    },
  });

  return {
    collectionId: collection.id,
    id,
    load: () =>
      prisma.link.findUniqueOrThrow({
        where: { id },
        include: { tags: true, collection: { include: { owner: true } } },
      }),
  };
};

describe("archiveHandler, links without an address", () => {
  it("marks an uploaded PDF's other formats unavailable without opening the browser", async () => {
    const link = await createLink({
      type: "pdf",
      pdf: "archives/1/1.pdf",
      preview: "unavailable",
    });

    await archiveHandler(await link.load(), noBrowser);

    expect(noBrowser.newContext).not.toHaveBeenCalled();
    const after = await link.load();
    expect(after.lastPreserved).not.toBeNull();
    expect(after.readable).toBe("unavailable");
    expect(after.monolith).toBe("unavailable");
  });

  it("skips a URL link entirely when the browser is disabled", async () => {
    vi.stubEnv("DISABLE_BROWSER", "true");
    const link = await createLink({
      url: "https://example.com/article",
      monolith: "archives/1/1.html",
    });

    await archiveHandler(await link.load(), noBrowser);

    expect(noBrowser.newContext).not.toHaveBeenCalled();
    const after = await link.load();
    expect(after.lastPreserved).not.toBeNull();
    expect(after.readable).toBe("unavailable");
    expect(after.monolith).toBe("unavailable");
  });
});

const article = (marker: string) =>
  `<!doctype html><html><head><title>${marker}</title><meta name="description" content="desc"></head><body><article><h1>${marker}</h1>${`<p>${marker} paragraph with enough words to count as an article for the reader view. </p>`.repeat(
    12
  )}</article></body></html>`;

const uploadedLink = async (
  body: string | Buffer,
  owner: { readable?: boolean } = {},
  tags: { name: string; archiveAsReadable?: boolean }[] = [],
  data: Record<string, unknown> = {}
) => {
  const link = await createLink({ type: "monolith", ...data }, owner, tags);
  const path = `archives/${link.collectionId}/${link.id}.html`;
  files.set(path, Buffer.isBuffer(body) ? body : Buffer.from(body));
  await prisma.link.update({
    where: { id: link.id },
    data: { monolith: path, preview: "unavailable" },
  });
  return { ...link, path };
};

const readableOf = (link: { collectionId: number; id: number }) => {
  const file = files.get(
    `archives/${link.collectionId}/${link.id}_readability.json`
  );
  return file ? JSON.parse(file.toString()) : undefined;
};

describe("archiveHandler, uploaded HTML files", () => {
  it("makes the reader view from the file, without the browser, keeping the file", async () => {
    const link = await uploadedLink(article("first-upload"));

    await archiveHandler(await link.load(), noBrowser);

    expect(noBrowser.newContext).not.toHaveBeenCalled();
    const after = await link.load();
    expect(after.readable).toBe(
      `archives/${link.collectionId}/${link.id}_readability.json`
    );
    expect(after.textContent).toContain("first-upload paragraph");
    expect(readableOf(link)?.textContent).toContain("first-upload paragraph");
    expect(after.monolith).toBe(link.path);
    expect(after.lastPreserved).not.toBeNull();
    expect(after.image).toBe("unavailable");
    expect(after.pdf).toBe("unavailable");
    expect(after.preview).toBe("unavailable");
    expect(after.indexVersion).toBeNull();
    expect(after.type).toBe("monolith");
  });

  it("still makes it when the browser is disabled", async () => {
    vi.stubEnv("DISABLE_BROWSER", "true");
    const link = await uploadedLink(article("no-browser"));

    await archiveHandler(await link.load(), noBrowser);

    const after = await link.load();
    expect(after.monolith).toBe(link.path);
    expect(after.textContent).toContain("no-browser paragraph");
  });

  it("follows the Readable archive setting, and a tag's over the user's", async () => {
    const off = await uploadedLink(article("readable-off"), {
      readable: false,
    });
    await archiveHandler(await off.load(), noBrowser);
    const offAfter = await off.load();
    expect(offAfter.readable).toBe("unavailable");
    expect(offAfter.textContent).toBeNull();
    expect(offAfter.monolith).toBe(off.path);
    expect(offAfter.lastPreserved).not.toBeNull();

    const tagOn = await uploadedLink(article("tag-on"), { readable: false }, [
      { name: `tag-on-${unique()}`, archiveAsReadable: true },
    ]);
    await archiveHandler(await tagOn.load(), noBrowser);
    expect((await tagOn.load()).textContent).toContain("tag-on paragraph");

    const tagOff = await uploadedLink(article("tag-off"), { readable: true }, [
      { name: `tag-off-${unique()}`, archiveAsReadable: false },
    ]);
    await archiveHandler(await tagOff.load(), noBrowser);
    const tagOffAfter = await tagOff.load();
    expect(tagOffAfter.readable).toBe("unavailable");
    expect(tagOffAfter.textContent).toBeNull();
    expect(tagOffAfter.monolith).toBe(tagOff.path);
  });

  it("reads the file in the encoding it declares, and UTF-8 when it declares none", async () => {
    const latin1 = Buffer.concat([
      Buffer.from('<html><head><meta charset="windows-1252"><title>Caf'),
      Buffer.from([0xe9]),
      Buffer.from("</title></head><body><article><p>"),
      Buffer.from("Le caf\xe9 na\xefve est tr\xe8s bon. ".repeat(20), "latin1"),
      Buffer.from("</p></article></body></html>"),
    ]);
    const a = await uploadedLink(latin1);
    await archiveHandler(await a.load(), noBrowser);
    expect((await a.load()).textContent).toContain(
      "Le café naïve est très bon."
    );

    const utf8 = await uploadedLink(
      `<html><head><title>x</title></head><body><article><p>${"Ünïcödé ✓ 日本語のテキスト. ".repeat(
        20
      )}</p></article></body></html>`
    );
    await archiveHandler(await utf8.load(), noBrowser);
    expect((await utf8.load()).textContent).toContain(
      "Ünïcödé ✓ 日本語のテキスト."
    );

    const bom = await uploadedLink(
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(
          `<html><body><article><p>${"Avec BOM é. ".repeat(
            30
          )}</p></article></body></html>`
        ),
      ])
    );
    await archiveHandler(await bom.load(), noBrowser);
    expect((await bom.load()).textContent).toContain("Avec BOM é.");

    const sjis = await uploadedLink(
      Buffer.concat([
        Buffer.from(
          '<html><head><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"></head><body><article><p>'
        ),
        Buffer.from(
          Array(30)
            .fill([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x81, 0x42])
            .flat()
        ),
        Buffer.from("</p></article></body></html>"),
      ])
    );
    await archiveHandler(await sjis.load(), noBrowser);
    expect((await sjis.load()).textContent).toContain("日本語。");
  });

  it("neither runs the file's scripts nor fetches anything it points at", async () => {
    const http = await import("http");
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url || "");
      res.end("<script>parent.hit = true</script>");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;

    try {
      const link = await uploadedLink(
        `<html><head>
          <link rel="stylesheet" href="${origin}/style.css">
          <script src="${origin}/script.js"></script>
          <script>fetch("${origin}/inline"); document.body && (document.body.innerHTML = "replaced by script")</script>
          <meta http-equiv="refresh" content="0;url=${origin}/refresh">
        </head><body>
          <img src="${origin}/image.png">
          <iframe src="${origin}/frame"></iframe>
          <object data="${origin}/object"></object>
          <video poster="${origin}/poster.png"><source src="${origin}/video.mp4"></video>
          <article>${`<p>Kept words stay in the reader view, scripts or not. </p>`.repeat(
            12
          )}</article>
          <img src=x onerror="fetch('${origin}/onerror')">
        </body></html>`
      );

      await archiveHandler(await link.load(), noBrowser);
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(requests).toEqual([]);
      const after = await link.load();
      expect(after.textContent).toContain("Kept words stay in the reader view");
      expect(after.textContent).not.toContain("replaced by script");
      const readable = readableOf(link);
      expect(readable.content).not.toMatch(/<script|onerror=/i);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("finishes without a reader view when the file is missing, empty, or not an article", async () => {
    const missing = await createLink({
      type: "monolith",
      monolith: "archives/0/missing.html",
    });
    await archiveHandler(await missing.load(), noBrowser);
    const missingAfter = await missing.load();
    expect(missingAfter.readable).toBe("unavailable");
    expect(missingAfter.monolith).toBe("archives/0/missing.html");
    expect(missingAfter.lastPreserved).not.toBeNull();

    for (const body of ["", "   ", "<html></html>", "<script>x()</script>"]) {
      const link = await uploadedLink(body);
      await archiveHandler(await link.load(), noBrowser);
      const after = await link.load();
      expect(after.readable, JSON.stringify(body)).toBe("unavailable");
      expect(after.monolith).toBe(link.path);
      expect(after.lastPreserved).not.toBeNull();
    }
  });

  it("gets through a file that isn't really HTML", async () => {
    const link = await uploadedLink(
      Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    );

    await archiveHandler(await link.load(), noBrowser);

    const after = await link.load();
    expect(after.monolith).toBe(link.path);
    expect(after.lastPreserved).not.toBeNull();
  });

  it("keeps a reader view it already has", async () => {
    const link = await uploadedLink(article("already"), {}, [], {
      readable: "archives/0/existing_readability.json",
      textContent: "existing text",
    });

    await archiveHandler(await link.load(), noBrowser);

    const after = await link.load();
    expect(after.readable).toBe("archives/0/existing_readability.json");
    expect(after.textContent).toBe("existing text");
    expect(readableOf(link)).toBeUndefined();
  });

  it("reads the file from the Collection the Link was moved to", async () => {
    const link = await uploadedLink(article("moved"));
    const owner = (await link.load()).collection.ownerId;
    const target = await prisma.collection.create({
      data: { name: "Moved to", ownerId: owner, createdById: owner },
    });

    // What moving it does: the file moves, the saved path stays
    const movedPath = `archives/${target.id}/${link.id}.html`;
    files.set(movedPath, files.get(link.path)!);
    files.delete(link.path);
    await prisma.link.update({
      where: { id: link.id },
      data: { collectionId: target.id },
    });

    await archiveHandler(await link.load(), noBrowser);

    const after = await link.load();
    expect(after.textContent).toContain("moved paragraph");
    expect(after.readable).toBe(
      `archives/${target.id}/${link.id}_readability.json`
    );
  });

  it("doesn't read a file again after the worker went down reading it", async () => {
    const { readFile } = await import("@linkwarden/filesystem");
    // Where a crash mid-read leaves it: marked, but never finished
    const link = await uploadedLink(article("crashed"), {}, [], {
      readable: "unavailable",
    });
    vi.mocked(readFile).mockClear();

    await archiveHandler(await link.load(), noBrowser);

    expect(readFile).not.toHaveBeenCalled();
    const after = await link.load();
    expect(after.readable).toBe("unavailable");
    expect(after.lastPreserved).not.toBeNull();
    expect(after.monolith).toBe(link.path);
  });

  it("preserves a type-monolith Link that has an address from its address", async () => {
    const link = await createLink({
      type: "monolith",
      url: "https://example.com/has-address",
    });

    await expect(archiveHandler(await link.load(), noBrowser)).rejects.toThrow(
      "The browser was opened"
    );
  });
});
