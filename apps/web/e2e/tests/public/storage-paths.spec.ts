import crypto from "crypto";
import fs from "fs";
import path from "path";
import { expect, test } from "../../index";
import {
  auth,
  createCollection,
  createLink,
  createUser,
  readPdf,
  uploadPdf,
} from "@/e2e/data/api";

// Where the server under test keeps its local files. These tests read the disk
// directly, so they only run when it's set (CI sets it to the checkout's data
// folder, where the server started from apps/web stores them).
const STORE = process.env.E2E_STORAGE_DIR as string;
const at = (...p: (string | number)[]) => path.join(STORE, ...p.map(String));

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
// 1x1 baseline JPEG
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64"
);

test.describe("Local storage paths", () => {
  test.skip(!STORE, "E2E_STORAGE_DIR isn't set");

  test("an uploaded archive is written, served, moved and removed in the storage folder", async ({
    request,
  }) => {
    const owner = await createUser(request, "store");
    const from = await createCollection(request, owner);
    const to = await createCollection(request, owner);
    const link = await createLink(request, owner, from.id);

    // Creating a collection makes its folders up front
    expect(fs.statSync(at("archives", from.id)).isDirectory()).toBe(true);
    expect(fs.statSync(at("archives/preview", from.id)).isDirectory()).toBe(
      true
    );

    expect((await uploadPdf(request, owner, link.id, "MARK_PDF")).ok()).toBe(
      true
    );
    expect(
      fs.readFileSync(at("archives", from.id, `${link.id}.pdf`), "utf8")
    ).toContain("MARK_PDF");
    expect(await readPdf(request, owner, link.id)).toContain("MARK_PDF");

    const png = await request.post(`/api/v1/archives/${link.id}?format=0`, {
      headers: auth(owner),
      multipart: {
        file: { name: "s.png", mimeType: "image/png", buffer: PNG },
      },
    });
    expect(png.status()).toBe(200);
    expect(fs.readFileSync(at("archives", from.id, `${link.id}.png`))).toEqual(
      PNG
    );
    expect(
      fs.existsSync(at("archives/preview", from.id, `${link.id}.jpeg`))
    ).toBe(true);

    const gotPng = await request.get(`/api/v1/archives/${link.id}?format=0`, {
      headers: auth(owner),
    });
    expect(gotPng.status()).toBe(200);
    expect(Buffer.from(await gotPng.body())).toEqual(PNG);

    const preview = await request.get(
      `/api/v1/archives/${link.id}?format=1&preview=true`,
      { headers: auth(owner) }
    );
    expect(preview.status()).toBe(200);

    const moved = await request.put(`/api/v1/links/${link.id}`, {
      headers: auth(owner),
      data: {
        id: link.id,
        name: link.name,
        url: link.url,
        collection: { id: to.id, ownerId: owner.id },
        tags: [],
      },
    });
    expect(moved.status()).toBe(200);
    await expect
      .poll(() => fs.existsSync(at("archives", to.id, `${link.id}.pdf`)))
      .toBe(true);
    await expect
      .poll(() => fs.existsSync(at("archives", to.id, `${link.id}.png`)))
      .toBe(true);
    await expect
      .poll(() =>
        fs.existsSync(at("archives/preview", to.id, `${link.id}.jpeg`))
      )
      .toBe(true);
    expect(fs.existsSync(at("archives", from.id, `${link.id}.pdf`))).toBe(
      false
    );
    expect(fs.existsSync(at("archives", from.id, `${link.id}.png`))).toBe(
      false
    );
    expect(await readPdf(request, owner, link.id)).toContain("MARK_PDF");

    const deleted = await request.delete(`/api/v1/links/${link.id}`, {
      headers: auth(owner),
    });
    expect(deleted.status()).toBe(200);
    await expect
      .poll(() => fs.existsSync(at("archives", to.id, `${link.id}.pdf`)))
      .toBe(false);
    await expect
      .poll(() => fs.existsSync(at("archives", to.id, `${link.id}.png`)))
      .toBe(false);
    await expect
      .poll(() =>
        fs.existsSync(at("archives/preview", to.id, `${link.id}.jpeg`))
      )
      .toBe(false);
  });

  test("deleting a collection removes its archive folders", async ({
    request,
  }) => {
    const owner = await createUser(request, "storedel");
    const collection = await createCollection(request, owner);
    const link = await createLink(request, owner, collection.id);
    expect((await uploadPdf(request, owner, link.id, "GONE")).ok()).toBe(true);
    expect(fs.existsSync(at("archives", collection.id, `${link.id}.pdf`))).toBe(
      true
    );

    const res = await request.delete(`/api/v1/collections/${collection.id}`, {
      headers: auth(owner),
    });
    expect(res.status()).toBe(200);
    await expect
      .poll(() => fs.existsSync(at("archives", collection.id)))
      .toBe(false);
    await expect
      .poll(() => fs.existsSync(at("archives/preview", collection.id)))
      .toBe(false);
    // The folders every collection shares stay
    expect(fs.existsSync(at("archives"))).toBe(true);
    expect(fs.existsSync(at("archives/preview"))).toBe(true);
  });

  test("an avatar is stored, served and removed in the storage folder", async ({
    request,
  }) => {
    const user = await createUser(request, "storeavatar");
    const me = await (
      await request.get(`/api/v1/users/${user.id}`, { headers: auth(user) })
    ).json();
    const body = {
      ...me.response,
      image: "data:image/jpeg;base64," + JPEG.toString("base64"),
    };

    const put = await request.put(`/api/v1/users/${user.id}`, {
      headers: auth(user),
      data: body,
    });
    expect(put.status(), await put.text()).toBe(200);
    expect(fs.readFileSync(at("uploads/avatar", `${user.id}.jpg`))).toEqual(
      JPEG
    );

    const got = await request.get(`/api/v1/avatar/${user.id}`, {
      headers: auth(user),
    });
    expect(got.status()).toBe(200);
    expect(Buffer.from(await got.body())).toEqual(JPEG);

    const cleared = await request.put(`/api/v1/users/${user.id}`, {
      headers: auth(user),
      data: { ...body, image: "" },
    });
    expect(cleared.status()).toBe(200);
    await expect
      .poll(() => fs.existsSync(at("uploads/avatar", `${user.id}.jpg`)))
      .toBe(false);

    const missing = await request.get(`/api/v1/avatar/${user.id}`, {
      headers: auth(user),
    });
    expect(missing.status()).toBe(404);
  });

  test("another user can't read the file, and path tricks don't reach other files in the storage folder", async ({
    request,
  }) => {
    const owner = await createUser(request, "storeown");
    const other = await createUser(request, "storeother");
    const collection = await createCollection(request, owner);
    const link = await createLink(request, owner, collection.id);
    expect((await uploadPdf(request, owner, link.id, "SECRET_PDF")).ok()).toBe(
      true
    );

    const peek = await request.get(`/api/v1/archives/${link.id}?format=2`, {
      headers: auth(other),
    });
    expect(peek.status()).not.toBe(200);
    expect(await peek.text()).not.toContain("SECRET_PDF");

    // Files the tricks below would reach if a route joined them into a path
    const token = `canary-${crypto.randomUUID()}`;
    const canaries = ["", "archives", "uploads"].flatMap((folder) =>
      ["txt", "pdf", "png", "jpg", "jpeg", "html"].map((ext) =>
        at(folder, `notes-canary.${ext}`)
      )
    );

    try {
      for (const file of canaries) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, token);
      }

      for (const url of [
        `/api/v1/archives/..%2Fnotes-canary?format=2`,
        `/api/v1/archives/..%2F..%2Fnotes-canary.txt?format=2`,
        `/api/v1/archives/${link.id}%2F..%2F..%2Fnotes-canary?format=2`,
        `/api/v1/archives/${link.id}?format=..%2F..%2Fnotes-canary.txt`,
        `/api/v1/archives/${link.id}?format=2&preview=..%2F..%2Fnotes-canary`,
        `/api/v1/avatar/..%2Fnotes-canary`,
        `/api/v1/avatar/..%2F..%2Fnotes-canary`,
        `/api/v1/avatar/${owner.id}%2F..%2F..%2Fnotes-canary`,
      ]) {
        const res = await request.get(url, { headers: auth(owner) });
        expect(await res.text(), url).not.toContain(token);
      }
    } finally {
      for (const file of canaries) fs.rmSync(file, { force: true });
    }
  });
});
