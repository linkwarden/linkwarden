import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "http";
import { AddressInfo } from "net";
import { ArchivedFormat } from "@linkwarden/types/global";

// Uploads files to existing links through the real archive route, over HTTP so
// formidable parses a real multipart body, against a real database
// (DATABASE_URL). Signing in is replaced by an x-user-id header and files are
// kept in memory; permissions, MIME checks and database writes are real.

const { files } = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock("@linkwarden/filesystem", () => ({
  createFile: vi.fn(async ({ filePath, data }) => {
    files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }),
  createFolder: vi.fn(),
  readFile: vi.fn(async (filePath: string) =>
    files.has(filePath)
      ? { file: files.get(filePath), contentType: "text/html", status: 200 }
      : { file: "File not found.", contentType: "text/plain", status: 404 }
  ),
  removeFile: vi.fn(async ({ filePath }) => {
    files.delete(filePath);
  }),
  removeFiles: vi.fn(),
  moveFiles: vi.fn(),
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

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL must be set to run these tests.");

  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("NEXT_PUBLIC_DEMO", "");
  for (const key of [
    "SPACES_KEY",
    "SPACES_SECRET",
    "SPACES_ENDPOINT",
    "SPACES_BUCKET_NAME",
    "SPACES_REGION",
  ])
    delete process.env[key];

  prisma = (await import("@linkwarden/prisma")).prisma;
  const handler = (await import("@/pages/api/v1/archives/[linkId]")).default;

  server = http.createServer((req, res: any) => {
    const url = new URL(req.url || "/", "http://localhost");
    (req as any).query = {
      ...Object.fromEntries(url.searchParams),
      linkId: url.pathname.split("/").pop(),
    };
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
      return res;
    };
    res.send = (body: any) => {
      res.end(body);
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
});

const createUser = async (label: string) => {
  const user = await prisma.user.create({
    data: {
      username: `upload-${label}-${unique()}`,
      email: `upload-${label}-${unique()}@example.com`,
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
  }[] = []
) =>
  prisma.collection.create({
    data: {
      name: `Upload test ${unique()}`,
      ownerId,
      createdById: ownerId,
      members: { create: members },
    },
  });

const createLink = (
  collectionId: number,
  createdById: number,
  data: Record<string, unknown> = {}
) =>
  prisma.link.create({
    data: {
      name: "Upload test link",
      collectionId,
      createdById,
      collectionOrder: 1,
      ...data,
    },
  });

const html = (text: string) =>
  `<!doctype html><html><head><title>${text}</title></head><body><p>${text}</p></body></html>`;

const upload = async (
  userId: number,
  linkId: number,
  format: number,
  file: { body: string | Buffer; type: string; name: string },
  extra = ""
) => {
  const form = new FormData();
  form.append("file", new Blob([file.body], { type: file.type }), file.name);

  const res = await fetch(
    `${base}/api/v1/archives/${linkId}?format=${format}${extra}`,
    { method: "POST", body: form, headers: { "x-user-id": String(userId) } }
  );

  return { status: res.status, body: (await res.json()) as any };
};

const htmlFile = (text: string) => ({
  body: html(text),
  type: "text/html",
  name: "page.html",
});

describe("POST /api/v1/archives/[linkId], existing behavior", () => {
  it("stores an HTML upload on a URL link as its webpage, leaving its other formats alone", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const preservedAt = new Date("2026-01-02T03:04:05.000Z");
    const link = await createLink(collection.id, owner.id, {
      url: "https://example.com/article",
      preview: "archives/preview/1/1.jpeg",
      readable: "archives/1/1_readability.json",
      textContent: "kept text",
      lastPreserved: preservedAt,
      indexVersion: 7,
    });

    const readablePath = `archives/${collection.id}/${link.id}_readability.json`;
    files.set(readablePath, Buffer.from('{"textContent":"kept text"}'));

    const res = await upload(owner.id, link.id, 4, htmlFile("url-upload"));
    expect(res.status).toBe(200);
    expect(files.has(readablePath)).toBe(true);

    const path = `archives/${collection.id}/${link.id}.html`;
    expect(files.get(path)?.toString()).toContain("url-upload");

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.monolith).toBe(path);
    expect(after.type).toBe("url");
    expect(after.preview).toBe("archives/preview/1/1.jpeg");
    expect(after.readable).toBe("archives/1/1_readability.json");
    expect(after.textContent).toBe("kept text");
    expect(after.lastPreserved?.toISOString()).toBe(preservedAt.toISOString());
    expect(after.indexVersion).toBe(7);
    expect(after.clientSide).toBe(true);
  });

  it("marks an uploaded PDF's preview unavailable", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const link = await createLink(collection.id, owner.id, { type: "pdf" });

    const res = await upload(owner.id, link.id, ArchivedFormat.pdf, {
      body: "%PDF-1.4\nhello\n%%EOF\n",
      type: "application/pdf",
      name: "file.pdf",
    });
    expect(res.status).toBe(200);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.pdf).toBe(`archives/${collection.id}/${link.id}.pdf`);
    expect(after.preview).toBe("unavailable");
    expect(after.lastPreserved).toBeNull();
  });

  it("refuses an HTML upload from someone outside the collection", async () => {
    const owner = await createUser("owner");
    const stranger = await createUser("stranger");
    const collection = await createCollection(owner.id);
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
    });

    const res = await upload(stranger.id, link.id, 4, htmlFile("stranger"));
    expect(res.status).toBe(400);
    expect(files.has(`archives/${collection.id}/${link.id}.html`)).toBe(false);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.monolith).toBeNull();
  });

  it("lets a contributor upload to their own link only, and a viewer to none", async () => {
    const owner = await createUser("owner");
    const contributor = await createUser("contributor");
    const viewer = await createUser("viewer");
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
        canUpdate: false,
        canDelete: false,
      },
    ]);
    const ownersLink = await createLink(collection.id, owner.id, {
      type: "monolith",
    });
    const contributorsLink = await createLink(collection.id, contributor.id, {
      type: "monolith",
    });

    expect(
      (await upload(contributor.id, ownersLink.id, 4, htmlFile("c-other")))
        .status
    ).toBe(400);
    expect(
      (await upload(viewer.id, ownersLink.id, 4, htmlFile("v-other"))).status
    ).toBe(400);
    expect(
      (await upload(viewer.id, contributorsLink.id, 4, htmlFile("v-own")))
        .status
    ).toBe(400);
    expect(files.has(`archives/${collection.id}/${ownersLink.id}.html`)).toBe(
      false
    );

    expect(
      (await upload(contributor.id, contributorsLink.id, 4, htmlFile("c-own")))
        .status
    ).toBe(200);
    expect(
      files
        .get(`archives/${collection.id}/${contributorsLink.id}.html`)
        ?.toString()
    ).toContain("c-own");
  });

  it("refuses files whose MIME type doesn't match the format", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
    });

    const attempts = [
      // Webpage format, but not text/html
      { format: 4, file: { ...htmlFile("plain"), type: "text/plain" } },
      {
        format: 4,
        file: { ...htmlFile("xhtml"), type: "application/xhtml+xml" },
      },
      { format: 4, file: { ...htmlFile("svg"), type: "image/svg+xml" } },
      // HTML sent as another format
      { format: ArchivedFormat.png, file: htmlFile("as-png") },
      { format: ArchivedFormat.pdf, file: htmlFile("as-pdf") },
    ];

    for (const { format, file } of attempts) {
      const res = await upload(owner.id, link.id, format, file);
      expect(res.status, `${format} ${file.type}`).toBe(400);
    }

    expect(files.has(`archives/${collection.id}/${link.id}.html`)).toBe(false);
    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.monolith).toBeNull();
    expect(after.image).toBeNull();
    expect(after.pdf).toBeNull();
  });

  it("refuses HTML as a banner and refuses readable uploads", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
    });

    const asPreview = await upload(
      owner.id,
      link.id,
      ArchivedFormat.jpeg,
      htmlFile("banner"),
      "&preview=true"
    );
    expect(asPreview.status).toBe(400);

    const asReadable = await upload(
      owner.id,
      link.id,
      ArchivedFormat.readability,
      htmlFile("readable")
    );
    expect(asReadable.status).toBe(400);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.preview).toBeNull();
    expect(after.readable).toBeNull();
    expect(after.monolith).toBeNull();
  });
});

// A 1x1 PNG, for banner uploads
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

describe("POST /api/v1/archives/[linkId], uploaded HTML files", () => {
  it("stores the file of a new HTML Link, with no preview to wait for", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
    });

    const res = await upload(owner.id, link.id, 4, htmlFile("first"));
    expect(res.status).toBe(200);
    expect(res.body.response.monolith).toBe(
      `archives/${collection.id}/${link.id}.html`
    );

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.monolith).toBe(`archives/${collection.id}/${link.id}.html`);
    expect(after.preview).toBe("unavailable");
    expect(after.lastPreserved).toBeNull();
    expect(after.readable).toBeNull();
    expect(after.type).toBe("monolith");
  });

  it("replaces the file and nothing else, since nothing else is made from it", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const preservedAt = new Date("2026-04-05T06:07:08.000Z");
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
      monolith: `archives/${collection.id}/old.html`,
      preview: "unavailable",
      lastPreserved: preservedAt,
      indexVersion: 3,
    });

    const res = await upload(owner.id, link.id, 4, htmlFile("replacement"));
    expect(res.status).toBe(200);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(
      files.get(`archives/${collection.id}/${link.id}.html`)?.toString()
    ).toContain("replacement");
    expect(after.monolith).toBe(`archives/${collection.id}/${link.id}.html`);
    expect(after.readable).toBeNull();
    expect(after.lastPreserved?.toISOString()).toBe(preservedAt.toISOString());
    expect(after.indexVersion).toBe(3);
    expect(after.preview).toBe("unavailable");
  });

  it("keeps a banner the Link already has", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
      preview: `archives/preview/${collection.id}/1.jpeg`,
    });

    expect(
      (await upload(owner.id, link.id, 4, htmlFile("with-banner"))).status
    ).toBe(200);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.preview).toBe(`archives/preview/${collection.id}/1.jpeg`);
  });

  it("doesn't throw away the reader view when only a banner is uploaded", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const preservedAt = new Date("2026-02-03T04:05:06.000Z");
    const link = await createLink(collection.id, owner.id, {
      type: "monolith",
      monolith: `archives/${collection.id}/1.html`,
      preview: "unavailable",
      readable: `archives/${collection.id}/1_readability.json`,
      textContent: "kept",
      lastPreserved: preservedAt,
    });

    const res = await upload(
      owner.id,
      link.id,
      ArchivedFormat.jpeg,
      { body: PNG, type: "image/png", name: "banner.png" },
      "&preview=true"
    );
    expect(res.status).toBe(200);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.readable).toBe(`archives/${collection.id}/1_readability.json`);
    expect(after.textContent).toBe("kept");
    expect(after.lastPreserved?.toISOString()).toBe(preservedAt.toISOString());
    expect(after.monolith).toBe(`archives/${collection.id}/1.html`);
  });

  it("treats HTML on another kind of Link without an address as an extra format only", async () => {
    const owner = await createUser("owner");
    const collection = await createCollection(owner.id);
    const preservedAt = new Date("2026-03-04T05:06:07.000Z");
    const link = await createLink(collection.id, owner.id, {
      type: "pdf",
      pdf: `archives/${collection.id}/1.pdf`,
      readable: "unavailable",
      lastPreserved: preservedAt,
    });

    expect(
      (await upload(owner.id, link.id, 4, htmlFile("on-pdf"))).status
    ).toBe(200);

    const after = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(after.monolith).toBe(`archives/${collection.id}/${link.id}.html`);
    expect(after.type).toBe("pdf");
    expect(after.readable).toBe("unavailable");
    expect(after.preview).toBeNull();
    expect(after.lastPreserved?.toISOString()).toBe(preservedAt.toISOString());
  });
});

describe("postLink, link types", () => {
  it("creates an HTML file Link without an address, and ignores the type with one", async () => {
    const postLink = (await import("@/lib/api/controllers/links/postLink"))
      .default;
    const owner = await createUser("poster");
    const collection = await createCollection(owner.id);

    const file = await postLink(
      { type: "monolith", collection: { id: collection.id } } as any,
      owner.id
    );
    expect(file.status).toBe(200);
    expect((file.response as any).type).toBe("monolith");
    expect((file.response as any).url).toBeNull();
    expect((file.response as any).lastPreserved).toBeNull();

    // localhost is never fetched, so no request leaves the machine
    const address = await postLink(
      {
        type: "monolith",
        url: "http://localhost/html-upload-test",
        collection: { id: collection.id },
      } as any,
      owner.id
    );
    expect(address.status).toBe(200);
    expect((address.response as any).type).toBe("url");

    const unknown = await postLink(
      { type: "html", collection: { id: collection.id } } as any,
      owner.id
    );
    expect(unknown.status).toBe(400);
  });

  it("rejects a repeated URL saved with a trailing slash when duplicates are prevented", async () => {
    const postLink = (await import("@/lib/api/controllers/links/postLink"))
      .default;
    const owner = await createUser("postdupes");
    await prisma.user.update({
      where: { id: owner.id },
      data: { preventDuplicateLinks: true },
    });
    const collection = await createCollection(owner.id);
    const url = "http://localhost/post-link-duplicate/";

    const first = await postLink(
      { url, collection: { id: collection.id } } as any,
      owner.id
    );
    expect(first.status).toBe(200);

    const second = await postLink(
      { url, collection: { id: collection.id } } as any,
      owner.id
    );
    expect(second.status).toBe(409);
    expect(second.response).toBe("Link already exists");
  });
});
