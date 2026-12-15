import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import http from "http";
import { AddressInfo } from "net";
import { ArchivedFormat } from "@linkwarden/types/global";

// Creates Links from files through the real POST /api/v1/archives route, over
// HTTP so formidable parses a real multipart body, against a real database
// (DATABASE_URL). Signing in is replaced by an x-user-id header, files are
// kept in memory and nothing is fetched from the network; collections,
// permissions, limits and database writes are real.

const { files, state, fetched } = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  state: {
    failWrites: false,
    onWrite: undefined as undefined | ((filePath: string) => Promise<void>),
  },
  fetched: [] as string[],
}));

vi.mock("@linkwarden/filesystem", () => ({
  // Like the real one, which reports a failed write rather than throwing
  createFile: vi.fn(async ({ filePath, data }) => {
    await state.onWrite?.(filePath);
    if (state.failWrites) return false;
    files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(data));
    return true;
  }),
  createFolder: vi.fn(),
  readFile: vi.fn(),
  removeFile: vi.fn(async ({ filePath }) => {
    files.delete(filePath);
  }),
  removeFiles: vi.fn(async (linkId: number, collectionId: number) => {
    for (const key of Array.from(files.keys()))
      if (
        key.startsWith(`archives/${collectionId}/${linkId}.`) ||
        key.startsWith(`archives/${collectionId}/${linkId}_`) ||
        key === `archives/preview/${collectionId}/${linkId}.jpeg`
      )
        files.delete(key);
  }),
  moveFiles: vi.fn(),
}));

vi.mock("@linkwarden/lib/safeFetch", () => ({
  safeFetch: vi.fn(async (url: string) => {
    fetched.push(url);
    throw new Error("No network in tests.");
  }),
}));

vi.mock("@/lib/api/verifyUser", () => ({
  default: vi.fn(async ({ req, res }: any) => {
    const { prisma } = await import("@linkwarden/prisma");
    const id = Number(req.headers["x-user-id"]);
    const user = id ? await prisma.user.findUnique({ where: { id } }) : null;
    if (!user) {
      res.status(401).json({ response: "You must be logged in." });
      return null;
    }
    return user;
  }),
}));

let prisma: typeof import("@linkwarden/prisma").prisma;
let server: http.Server;
let base = "";

const createdUserIds: number[] = [];

const MAX_LINKS = 5;

// A public address, so the route treats it like any web page. Uploaded HTML
// is read for its title instead of fetching it, and anything else that would
// be fetched hits the safeFetch mock above.
const PUBLIC_URL = "http://93.184.215.14/article";

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL must be set to run these tests.");

  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("NEXT_PUBLIC_DEMO", "");
  vi.stubEnv("NEXT_PUBLIC_MAX_FILE_BUFFER", "1");
  vi.stubEnv("MAX_LINKS_PER_USER", String(MAX_LINKS));
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", "");
  for (const key of [
    "SPACES_KEY",
    "SPACES_SECRET",
    "SPACES_ENDPOINT",
    "SPACES_BUCKET_NAME",
    "SPACES_REGION",
  ])
    delete process.env[key];

  prisma = (await import("@linkwarden/prisma")).prisma;
  const handler = (await import("@/pages/api/v1/archives")).default;

  server = http.createServer((req, res: any) => {
    const url = new URL(req.url || "/", "http://localhost");
    (req as any).query = Object.fromEntries(url.searchParams);
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
      return res;
    };
    handler(req as any, res);
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const id of createdUserIds)
    await prisma.user.delete({ where: { id } }).catch(() => {});
  await new Promise((resolve) => server?.close(resolve));
  await prisma?.$disconnect();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  state.failWrites = false;
  state.onWrite = undefined;
  fetched.length = 0;
});

const createUser = async (
  label: string,
  data: Record<string, unknown> = {}
) => {
  const user = await prisma.user.create({
    data: {
      username: `standalone-${label}-${unique()}`,
      email: `standalone-${label}-${unique()}@example.com`,
      ...data,
    },
  });
  createdUserIds.push(user.id);
  return user;
};

const createCollection = async (
  ownerId: number,
  members: {
    userId: number;
    canCreate: boolean;
    canUpdate: boolean;
    canDelete: boolean;
  }[] = [],
  name = `Standalone test ${unique()}`
) =>
  prisma.collection.create({
    data: {
      name,
      ownerId,
      createdById: ownerId,
      members: { create: members },
    },
  });

type UploadFile = { body: string | Buffer; type: string; name: string };

const post = async (
  userId: number | null,
  format: number | null,
  file: UploadFile | UploadFile[] | null,
  fields: Record<string, string | string[]> = {},
  extra = ""
) => {
  const form = new FormData();
  for (const f of file ? (Array.isArray(file) ? file : [file]) : [])
    form.append("file", new Blob([f.body], { type: f.type }), f.name);
  for (const [key, value] of Object.entries(fields))
    for (const v of Array.isArray(value) ? value : [value]) form.append(key, v);

  const res = await fetch(
    `${base}/api/v1/archives${
      format === null ? "?" : `?format=${format}`
    }${extra}`,
    {
      method: "POST",
      body: form,
      headers: userId ? { "x-user-id": String(userId) } : {},
    }
  );

  return { status: res.status, body: (await res.json()) as any };
};

const html = (title: string, prelude = "") =>
  `<!doctype html>${prelude}<html><head><title>${title}</title></head><body><p>${title}</p></body></html>`;

const htmlFile = (title: string, prelude = ""): UploadFile => ({
  body: html(title, prelude),
  type: "text/html",
  name: "page.html",
});

const pdfFile = (name = "report.pdf"): UploadFile => ({
  body: "%PDF-1.4\nhello\n%%EOF\n",
  type: "application/pdf",
  name,
});

// A 1x1 PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const pngFile = (name = "photo.png"): UploadFile => ({
  body: PNG,
  type: "image/png",
  name,
});

const linksOf = (userId: number) =>
  prisma.link.findMany({
    where: { createdById: userId },
    include: { tags: true, collection: true },
    orderBy: { id: "asc" },
  });

const filesOf = (collectionId: number) =>
  Array.from(files.keys()).filter(
    (key) =>
      key.startsWith(`archives/${collectionId}/`) ||
      key.startsWith(`archives/preview/${collectionId}/`)
  );

describe("POST /api/v1/archives, what existing callers get", () => {
  it("makes a SingleFile upload a Link to its page, for the worker to finish from the file", async () => {
    const user = await createUser("singlefile");

    const res = await post(
      user.id,
      ArchivedFormat.monolith,
      htmlFile("Saved title"),
      {
        url: PUBLIC_URL,
      }
    );
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    expect(res.body.response.id).toBe(link.id);
    expect(link.url).toBe(PUBLIC_URL);
    expect(link.name).toBe("Saved title");
    expect(link.type).toBe("url");
    expect(link.collection.name).toBe("Unorganized");
    expect(link.collection.ownerId).toBe(user.id);
    expect(link.collection.parentId).toBeNull();

    const path = `archives/${link.collectionId}/${link.id}.html`;
    expect(link.monolith).toBe(path);
    expect(files.get(path)?.toString()).toBe(html("Saved title"));
    expect(link.clientSide).toBe(true);

    // Left for the worker, which makes the other formats from the file
    expect(link.lastPreserved).toBeNull();
    expect(link.aiTagged).toBe(false);
    expect(link.indexVersion).toBeNull();
    expect(link.preview).toBeNull();
    expect(link.readable).toBeNull();
    expect(link.image).toBeNull();
    expect(link.pdf).toBeNull();

    // The title comes from the file, not the live page
    expect(fetched).toEqual([]);
  });

  it("holds the worker off while the file is written", async () => {
    const user = await createUser("hold");
    const seen: (Date | null)[] = [];
    state.onWrite = async (filePath) => {
      const id = Number(filePath.split("/").pop()?.split(".")[0]);
      const link = await prisma.link.findUnique({ where: { id } });
      seen.push(link?.lastPreserved ?? null);
    };

    const res = await post(user.id, ArchivedFormat.monolith, htmlFile("hold"), {
      url: PUBLIC_URL,
    });
    expect(res.status).toBe(200);

    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBeNull();

    const [link] = await linksOf(user.id);
    expect(link.lastPreserved).toBeNull();
  });

  it("puts every upload in the same top-level Unorganized collection", async () => {
    const user = await createUser("unorganized");

    expect((await post(user.id, ArchivedFormat.pdf, pdfFile())).status).toBe(
      200
    );
    expect(
      (
        await post(user.id, ArchivedFormat.monolith, htmlFile("b"), {
          url: PUBLIC_URL,
        })
      ).status
    ).toBe(200);

    const links = await linksOf(user.id);
    expect(links).toHaveLength(2);
    expect(links[0].collectionId).toBe(links[1].collectionId);
    expect(await prisma.collection.count({ where: { ownerId: user.id } })).toBe(
      1
    );
  });

  it("stores a PDF with its preview marked unavailable", async () => {
    const user = await createUser("pdf");

    const res = await post(user.id, ArchivedFormat.pdf, pdfFile());
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    const path = `archives/${link.collectionId}/${link.id}.pdf`;
    expect(link.pdf).toBe(path);
    expect(files.has(path)).toBe(true);
    expect(link.preview).toBe("unavailable");
    expect(link.clientSide).toBe(true);
    expect(link.lastPreserved).toBeNull();
    expect(link.url).toBeNull();
  });

  it("stores an image and makes its preview", async () => {
    const user = await createUser("image");

    const res = await post(user.id, ArchivedFormat.png, pngFile());
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    const path = `archives/${link.collectionId}/${link.id}.png`;
    const preview = `archives/preview/${link.collectionId}/${link.id}.jpeg`;
    expect(link.image).toBe(path);
    expect(files.has(path)).toBe(true);
    expect(link.preview).toBe(preview);
    expect(files.has(preview)).toBe(true);
    expect(link.clientSide).toBe(true);
  });

  it("only makes the banner with preview=true", async () => {
    const user = await createUser("banner");

    const res = await post(
      user.id,
      ArchivedFormat.png,
      pngFile(),
      { url: PUBLIC_URL },
      "&preview=true"
    );
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    expect(link.url).toBe(PUBLIC_URL);
    expect(link.image).toBeNull();
    expect(files.has(`archives/${link.collectionId}/${link.id}.png`)).toBe(
      false
    );
    expect(link.preview).toBe(
      `archives/preview/${link.collectionId}/${link.id}.jpeg`
    );
    expect(link.lastPreserved).toBeNull();
  });

  it("refuses bad uploads and creates nothing for them", async () => {
    const user = await createUser("refused");

    const attempts: [string, Awaited<ReturnType<typeof post>>][] = [
      ["no format", await post(user.id, null, pdfFile())],
      ["unknown format", await post(user.id, 9, pdfFile())],
      [
        "readable format",
        await post(user.id, ArchivedFormat.readability, {
          body: "text",
          type: "text/plain",
          name: "a.txt",
        }),
      ],
      ["no file", await post(user.id, ArchivedFormat.pdf, null)],
      [
        "plain text as a webpage",
        await post(user.id, ArchivedFormat.monolith, {
          ...htmlFile("plain"),
          type: "text/plain",
        }),
      ],
      [
        "HTML as a PNG",
        await post(user.id, ArchivedFormat.png, htmlFile("as-png")),
      ],
      [
        "an empty PDF",
        await post(user.id, ArchivedFormat.pdf, { ...pdfFile(), body: "" }),
      ],
      [
        "a PDF over the size limit",
        await post(user.id, ArchivedFormat.pdf, {
          ...pdfFile(),
          body: Buffer.alloc(1024 * 1024 + 1, "a"),
        }),
      ],
      [
        "two files",
        await post(user.id, ArchivedFormat.pdf, [
          pdfFile("a.pdf"),
          pdfFile("b.pdf"),
        ]),
      ],
      [
        "a URL that isn't one",
        await post(user.id, ArchivedFormat.monolith, htmlFile("bad-url"), {
          url: "not a url",
        }),
      ],
    ];

    for (const [label, res] of attempts) {
      expect(res.status, label).toBeGreaterThanOrEqual(400);
      expect(typeof res.body.response, label).toBe("string");
    }

    expect(await linksOf(user.id)).toHaveLength(0);
    expect(
      await prisma.link.count({ where: { collection: { ownerId: user.id } } })
    ).toBe(0);
  });

  it("refuses someone who isn't signed in", async () => {
    const res = await post(null, ArchivedFormat.pdf, pdfFile());
    expect(res.status).toBe(401);
  });

  it("refuses an upload past the link limit and creates nothing", async () => {
    const user = await createUser("limit");
    const collection = await createCollection(user.id);
    await prisma.link.createMany({
      data: Array.from({ length: MAX_LINKS + 1 }, (_, i) => ({
        name: `existing ${i}`,
        collectionId: collection.id,
        createdById: user.id,
        collectionOrder: i,
      })),
    });

    const res = await post(user.id, ArchivedFormat.pdf, pdfFile());
    expect(res.status).toBe(400);
    expect(await linksOf(user.id)).toHaveLength(MAX_LINKS + 1);
    expect(filesOf(collection.id)).toEqual([]);
  });
});

describe("POST /api/v1/archives, a file Link in one request", () => {
  it("gives a file without an address its type and the file's name", async () => {
    const user = await createUser("types");

    expect(
      (await post(user.id, ArchivedFormat.pdf, pdfFile("q3.pdf"))).status
    ).toBe(200);
    expect(
      (await post(user.id, ArchivedFormat.png, pngFile("cat.png"))).status
    ).toBe(200);
    expect(
      (
        await post(user.id, ArchivedFormat.jpeg, {
          ...pngFile("dog.jpg"),
          type: "image/jpeg",
        })
      ).status
    ).toBe(200);
    expect(
      (
        await post(user.id, ArchivedFormat.monolith, {
          ...htmlFile("Inner title"),
          name: "notes.html",
        })
      ).status
    ).toBe(200);

    const [pdf, png, jpeg, page] = await linksOf(user.id);

    expect(pdf).toMatchObject({ type: "pdf", name: "q3.pdf", url: null });
    expect(png).toMatchObject({ type: "image", name: "cat.png", url: null });
    expect(jpeg).toMatchObject({ type: "image", name: "dog.jpg", url: null });
    expect(jpeg.image).toBe(`archives/${jpeg.collectionId}/${jpeg.id}.jpeg`);

    // Kept as a file like a PDF: no preview to wait for, never preserved
    expect(page).toMatchObject({
      type: "monolith",
      name: "notes.html",
      url: null,
      preview: "unavailable",
      monolith: `archives/${page.collectionId}/${page.id}.html`,
      lastPreserved: null,
      readable: null,
      clientSide: true,
    });
  });

  it("takes the name, description, collection and tags from the request", async () => {
    const user = await createUser("fields");
    const collection = await createCollection(user.id);
    const existingTag = await prisma.tag.create({
      data: { name: "kept", ownerId: user.id },
    });

    const res = await post(user.id, ArchivedFormat.pdf, pdfFile("file.pdf"), {
      name: "  Quarterly report ",
      description: "Numbers for Q3",
      collectionId: String(collection.id),
      tags: ["kept", " fresh ", "", "fresh"],
    });
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    expect(link.name).toBe("Quarterly report");
    expect(link.description).toBe("Numbers for Q3");
    expect(link.collectionId).toBe(collection.id);
    expect(link.tags.map((tag) => tag.name).sort()).toEqual(["fresh", "kept"]);
    expect(link.tags.find((tag) => tag.name === "kept")?.id).toBe(
      existingTag.id
    );
    expect(link.pdf).toBe(`archives/${collection.id}/${link.id}.pdf`);
    expect(files.has(`archives/${collection.id}/${link.id}.pdf`)).toBe(true);

    // The response carries what the client needs to show the new Link
    expect(res.body.response.collection.id).toBe(collection.id);
    expect(
      res.body.response.tags.map((tag: { name: string }) => tag.name).sort()
    ).toEqual(["fresh", "kept"]);
    expect(res.body.response.pdf).toBe(link.pdf);
  });

  it("finds or makes a collection by name, like POST /api/v1/links", async () => {
    const user = await createUser("byname");
    const unorganized = await createCollection(user.id, [], "Unorganized");

    expect(
      (
        await post(user.id, ArchivedFormat.pdf, pdfFile(), {
          collectionName: "Unorganized",
        })
      ).status
    ).toBe(200);
    expect(
      (
        await post(user.id, ArchivedFormat.pdf, pdfFile(), {
          collectionName: "Receipts",
        })
      ).status
    ).toBe(200);

    const [first, second] = await linksOf(user.id);
    expect(first.collectionId).toBe(unorganized.id);
    expect(second.collection.name).toBe("Receipts");
    expect(second.collection.ownerId).toBe(user.id);

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    expect(after.collectionOrder).toContain(second.collectionId);
  });

  it("only lets someone add to a collection they can create Links in", async () => {
    const owner = await createUser("owner");
    const contributor = await createUser("contributor");
    const viewer = await createUser("viewer");
    const stranger = await createUser("stranger");
    const collection = await createCollection(owner.id, [
      {
        userId: contributor.id,
        canCreate: true,
        canUpdate: false,
        canDelete: false,
      },
      {
        userId: viewer.id,
        canCreate: false,
        canUpdate: true,
        canDelete: true,
      },
    ]);

    for (const who of [viewer, stranger]) {
      const res = await post(who.id, ArchivedFormat.pdf, pdfFile(), {
        collectionId: String(collection.id),
        tags: ["sneaky"],
      });
      expect(res.status).toBe(400);
      expect(res.body.response).toBe("Collection is not accessible.");
    }

    const missing = await post(owner.id, ArchivedFormat.pdf, pdfFile(), {
      collectionId: "2147483000",
    });
    expect(missing.status).toBe(400);

    expect(
      await prisma.link.count({ where: { collectionId: collection.id } })
    ).toBe(0);
    expect(filesOf(collection.id)).toEqual([]);
    expect(await prisma.tag.count({ where: { name: "sneaky" } })).toBe(0);

    const res = await post(contributor.id, ArchivedFormat.pdf, pdfFile(), {
      collectionId: String(collection.id),
      tags: ["shared"],
    });
    expect(res.status).toBe(200);

    const [link] = await linksOf(contributor.id);
    expect(link.collectionId).toBe(collection.id);
    // Tags belong to the collection's owner, as with POST /api/v1/links
    expect(link.tags[0].ownerId).toBe(owner.id);
  });

  it("refuses fields that don't fit and creates nothing", async () => {
    const user = await createUser("badfields");

    const attempts: Record<string, string | string[]>[] = [
      { collectionId: "abc" },
      { collectionId: "1.5" },
      { collectionId: "-3" },
      { collectionId: "0" },
      { collectionId: "007" },
      { name: "n".repeat(2049) },
      { description: "d".repeat(2049) },
      { collectionName: "c".repeat(2049) },
      { tags: ["t".repeat(51)] },
    ];

    for (const fields of attempts) {
      const res = await post(user.id, ArchivedFormat.pdf, pdfFile(), fields);
      expect(res.status, JSON.stringify(fields).slice(0, 40)).toBe(400);
    }

    expect(await linksOf(user.id)).toHaveLength(0);
    expect(await prisma.collection.count({ where: { ownerId: user.id } })).toBe(
      0
    );
  });

  it("says what was wrong with a refused file", async () => {
    const user = await createUser("messages");

    const empty = await post(user.id, ArchivedFormat.pdf, {
      ...pdfFile(),
      body: "",
    });
    expect(empty.status).toBe(400);
    expect(empty.body.response).toMatch(/empty/i);
    expect(empty.body.response).not.toMatch(/MB/);

    const large = await post(user.id, ArchivedFormat.pdf, {
      ...pdfFile(),
      body: Buffer.alloc(1024 * 1024 + 1, "a"),
    });
    expect(large.status).toBe(400);
    expect(large.body.response).toMatch(/1MB/);

    const wrongType = await post(user.id, ArchivedFormat.pdf, {
      ...pdfFile(),
      type: "text/plain",
    });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.response).toMatch(/application\/pdf/);
    expect(wrongType.body.response).not.toMatch(/MB/);

    expect(await linksOf(user.id)).toHaveLength(0);
  });

  it("removes the Link again when its file can't be written", async () => {
    const user = await createUser("diskfull");
    state.failWrites = true;

    const res = await post(user.id, ArchivedFormat.png, pngFile());
    expect(res.status).toBeGreaterThanOrEqual(400);

    expect(await linksOf(user.id)).toHaveLength(0);
    const collections = await prisma.collection.findMany({
      where: { ownerId: user.id },
    });
    for (const collection of collections)
      expect(filesOf(collection.id)).toEqual([]);
  });

  it("removes the Link again when a PDF or HTML file can't be written", async () => {
    const user = await createUser("diskfull2");
    state.failWrites = true;

    for (const [format, file] of [
      [ArchivedFormat.pdf, pdfFile()],
      [ArchivedFormat.monolith, htmlFile("Unwritten")],
    ] as const) {
      const res = await post(user.id, format, file);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.body.response).toMatch(/couldn't store/i);
    }

    expect(await linksOf(user.id)).toHaveLength(0);
  });

  it("answers a database error without its details, and creates nothing", async () => {
    const user = await createUser("nulbyte");

    for (const fields of [
      { name: "bad\u0000name" },
      { description: "bad\u0000description" },
      { tags: ["bad\u0000tag"] },
    ]) {
      const res = await post(user.id, ArchivedFormat.pdf, pdfFile(), fields);
      expect(res.status, JSON.stringify(fields)).toBe(500);
      expect(res.body.response).toBe("Server Error");
      expect(JSON.stringify(res.body)).not.toMatch(/prisma|invocation|\//i);
    }

    expect(await linksOf(user.id)).toHaveLength(0);
  });

  it("refuses an upload once the user is at the link limit", async () => {
    const user = await createUser("atlimit");
    const collection = await createCollection(user.id);
    await prisma.link.createMany({
      data: Array.from({ length: MAX_LINKS }, (_, i) => ({
        name: `existing ${i}`,
        collectionId: collection.id,
        createdById: user.id,
        collectionOrder: i,
      })),
    });

    const res = await post(user.id, ArchivedFormat.pdf, pdfFile());
    expect(res.status).toBe(400);
    expect(await linksOf(user.id)).toHaveLength(MAX_LINKS);
  });

  it("counts Links the user made in someone else's collection towards their limit", async () => {
    const owner = await createUser("limitowner");
    const contributor = await createUser("limitcontributor");
    const shared = await createCollection(owner.id, [
      {
        userId: contributor.id,
        canCreate: true,
        canUpdate: false,
        canDelete: false,
      },
    ]);
    await prisma.link.createMany({
      data: Array.from({ length: MAX_LINKS }, (_, i) => ({
        name: `theirs ${i}`,
        collectionId: shared.id,
        createdById: contributor.id,
        collectionOrder: i,
      })),
    });

    const res = await post(contributor.id, ArchivedFormat.pdf, pdfFile());
    expect(res.status).toBe(400);
    expect(await linksOf(contributor.id)).toHaveLength(MAX_LINKS);
  });

  it("refuses a page the user already saved when they prevent duplicates", async () => {
    const user = await createUser("dupes", { preventDuplicateLinks: true });
    const collection = await createCollection(user.id);
    await prisma.link.create({
      data: {
        url: PUBLIC_URL,
        collectionId: collection.id,
        createdById: user.id,
        collectionOrder: 1,
      },
    });

    // The same address with a trailing slash, as POST /api/v1/links sees it
    const res = await post(user.id, ArchivedFormat.monolith, htmlFile("dupe"), {
      url: `${PUBLIC_URL}/`,
    });
    expect(res.status).toBe(409);
    expect(res.body.response).toBe("Link already exists");
    expect(await linksOf(user.id)).toHaveLength(1);
    expect(filesOf(collection.id)).toEqual([]);

    // A file without an address is never a duplicate
    expect((await post(user.id, ArchivedFormat.pdf, pdfFile())).status).toBe(
      200
    );
    expect((await post(user.id, ArchivedFormat.pdf, pdfFile())).status).toBe(
      200
    );
  });

  it("refuses a repeated page that was saved with a trailing slash", async () => {
    const user = await createUser("slashdupes", {
      preventDuplicateLinks: true,
    });
    const collection = await createCollection(user.id);
    await prisma.link.create({
      data: {
        url: `${PUBLIC_URL}/`,
        collectionId: collection.id,
        createdById: user.id,
        collectionOrder: 1,
      },
    });

    const res = await post(user.id, ArchivedFormat.monolith, htmlFile("dupe"), {
      url: `${PUBLIC_URL}/`,
    });
    expect(res.status).toBe(409);
    expect(res.body.response).toBe("Link already exists");
    expect(await linksOf(user.id)).toHaveLength(1);
  });

  it("still saves the same page twice for someone who allows duplicates", async () => {
    const user = await createUser("allowdupes");

    for (const title of ["one", "two"])
      expect(
        (
          await post(user.id, ArchivedFormat.monolith, htmlFile(title), {
            url: PUBLIC_URL,
          })
        ).status
      ).toBe(200);

    expect(await linksOf(user.id)).toHaveLength(2);
  });

  it("keeps the file of a page the server won't fetch, with nothing left for the worker", async () => {
    const user = await createUser("private");
    const before = Date.now();

    const res = await post(
      user.id,
      ArchivedFormat.monolith,
      htmlFile("Intranet page"),
      { url: "http://192.168.1.20/wiki" }
    );
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    expect(link.url).toBe("http://192.168.1.20/wiki");
    expect(link.name).toBe("Intranet page");
    expect(link.type).toBe("url");
    expect(link.monolith).toBe(`archives/${link.collectionId}/${link.id}.html`);
    expect(files.has(link.monolith!)).toBe(true);
    expect(link.clientSide).toBe(true);
    expect(link.readable).toBe("unavailable");
    expect(link.image).toBe("unavailable");
    expect(link.pdf).toBe("unavailable");
    expect(link.preview).toBe("unavailable");
    expect(link.indexVersion).toBeNull();
    expect(link.lastPreserved!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(fetched).toEqual([]);
  });

  it("keeps an uploaded image and its preview when the server won't fetch the page", async () => {
    const user = await createUser("privateimage");

    const res = await post(user.id, ArchivedFormat.png, pngFile(), {
      url: "http://localhost/photo",
    });
    expect(res.status).toBe(200);

    const [link] = await linksOf(user.id);
    expect(link.image).toBe(`archives/${link.collectionId}/${link.id}.png`);
    expect(link.preview).toBe(
      `archives/preview/${link.collectionId}/${link.id}.jpeg`
    );
    expect(link.monolith).toBe("unavailable");
    expect(link.pdf).toBe("unavailable");
    expect(link.lastPreserved).not.toBeNull();
  });
});
