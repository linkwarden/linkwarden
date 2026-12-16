import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import fs from "fs";
import os from "os";
import path from "path";

// PUT /api/v1/users/:id against a real database (DATABASE_URL) and the real
// local file storage, so the avatar file on disk is what gets checked.

vi.mock("next-i18next.config", async () => {
  const config: any = await import("@/next-i18next.config");
  return { i18n: (config.default ?? config).i18n };
});

vi.mock("@linkwarden/lib/meilisearchClient", () => ({
  meiliClient: null,
}));

vi.mock("@linkwarden/lib/transporter", () => ({
  default: { sendMail: vi.fn() },
}));

vi.mock("@/lib/api/sendChangeEmailVerificationRequest", () => ({
  default: vi.fn(),
}));

const PASSWORD = "Corr3ct-horse";
const NEW_PASSWORD = "N3w-battery-staple";

const jpeg = (marker: string) =>
  "data:image/jpeg;base64," +
  Buffer.from(`\xff\xd8\xff\xe0 avatar ${marker}`, "latin1").toString("base64");

let prisma: typeof import("@linkwarden/prisma").prisma;
let userRoute: typeof import("@/pages/api/v1/users/[id]").default;
let updateUserById: typeof import("@/lib/api/controllers/users/userId/updateUserById").default;
let createSession: typeof import("./controllers/session/createSession").default;

const createdUserIds: number[] = [];
let storageDir = "";
const triggerName = `lw_refuse_${process.pid}_${Date.now()}`;
const refuseName = `refuse-${process.pid}-${Date.now()}`;

const avatarPath = (id: number) =>
  path.join(storageDir, "uploads", "avatar", `${id}.jpg`);

const avatarBytes = (id: number) =>
  fs.existsSync(avatarPath(id)) ? fs.readFileSync(avatarPath(id)) : null;

const call = async (
  handler: any,
  request: { method: string; query: object; headers: object; body?: object }
) => {
  const state = {
    status: 200,
    body: undefined as any,
    threw: undefined as any,
  };
  const res: any = {
    status(code: number) {
      state.status = code;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    json(body: any) {
      state.body = body;
      return res;
    },
    send(body: any) {
      state.body = body;
      return res;
    },
    end: () => res,
  };

  try {
    await handler({ cookies: {}, ...request }, res);
  } catch (error) {
    // Next.js answers 500 when a handler throws
    state.status = 500;
    state.threw = error;
  }
  return state;
};

const uniqueName = (label: string) =>
  `${label}-${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 7)}`;

const bearer = async (userId: number) => ({
  authorization: `Bearer ${
    ((await createSession(userId, "Tests")).response as { token: string }).token
  }`,
});

// A user with a password whose avatar is already on disk
const createUserWithAvatar = async (label: string, marker = "old") => {
  const username = uniqueName(label);
  const user = await prisma.user.create({
    data: {
      username,
      email: `${username}@lab.test`,
      emailVerified: new Date(),
      name: label,
      password: bcrypt.hashSync(PASSWORD, 4),
    },
  });
  createdUserIds.push(user.id);

  const setUp = await putUser(user, user.id, {
    username,
    email: user.email,
    image: jpeg(marker),
  });
  expect(setUp.status).toBe(200);
  expect(avatarBytes(user.id)?.toString("latin1")).toContain(
    `avatar ${marker}`
  );

  return prisma.user.findUniqueOrThrow({ where: { id: user.id } });
};

const putUser = async (
  as: { id: number },
  targetId: number | string,
  body: Record<string, unknown>
) =>
  call(userRoute, {
    method: "PUT",
    query: { id: String(targetId) },
    headers: await bearer(as.id),
    body,
  });

const getUser = async (as: { id: number }, targetId: number | string) =>
  call(userRoute, {
    method: "GET",
    query: { id: String(targetId) },
    headers: await bearer(as.id),
  });

const stored = (id: number) => prisma.user.findUniqueOrThrow({ where: { id } });

describe.skipIf(!process.env.DATABASE_URL)(
  "PUT /api/v1/users/:id with a real database and disk",
  () => {
    beforeAll(async () => {
      storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-avatar-"));
      // The local storage joins the folder to cwd/../.., even an absolute one
      vi.stubEnv(
        "STORAGE_FOLDER",
        path.relative(path.resolve(process.cwd(), "../.."), storageDir)
      );
      for (const name of [
        "SPACES_ENDPOINT",
        "SPACES_REGION",
        "SPACES_KEY",
        "SPACES_SECRET",
      ])
        vi.stubEnv(name, "");
      vi.stubEnv("EMAIL_FROM", "");
      vi.stubEnv("EMAIL_SERVER", "");
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("NEXT_PUBLIC_DEMO", "false");
      vi.stubEnv("NEXTAUTH_SECRET", "update-user-avatar-files");
      vi.stubEnv("NEXT_PUBLIC_ADMIN", "0");

      prisma = (await import("@linkwarden/prisma")).prisma;
      userRoute = (await import("@/pages/api/v1/users/[id]")).default;
      updateUserById = (
        await import("@/lib/api/controllers/users/userId/updateUserById")
      ).default;
      createSession = (await import("./controllers/session/createSession"))
        .default;

      // Stands in for any failure of the update itself (a unique-constraint
      // race, a dropped connection): the database refuses the row
      await prisma.$executeRawUnsafe(
        `create function ${triggerName}() returns trigger language plpgsql as $$
         begin
           if new.name = '${refuseName}' then
             raise exception 'refused by test' using errcode = '23505';
           end if;
           return new;
         end $$`
      );
      await prisma.$executeRawUnsafe(
        `create trigger ${triggerName} before update on "User"
         for each row execute function ${triggerName}()`
      );
    });

    afterAll(async () => {
      if (prisma) {
        await prisma
          .$executeRawUnsafe(`drop trigger if exists ${triggerName} on "User"`)
          .catch(() => {});
        await prisma
          .$executeRawUnsafe(`drop function if exists ${triggerName}()`)
          .catch(() => {});
        await prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
        await prisma.$disconnect();
      }
      vi.unstubAllEnvs();
      if (storageDir) fs.rmSync(storageDir, { recursive: true, force: true });
    });

    it("an accepted upload writes the file and an accepted removal deletes it", async () => {
      const user = await createUserWithAvatar("accepted");

      const uploaded = await putUser(user, user.id, {
        username: user.username,
        image: jpeg("new"),
      });
      expect(uploaded.status).toBe(200);
      expect(uploaded.body.response.image).toMatch(
        new RegExp(`^uploads/avatar/${user.id}\\.jpg\\?\\d+$`)
      );
      expect(avatarBytes(user.id)?.toString("latin1")).toContain("avatar new");

      const removed = await putUser(user, user.id, {
        username: user.username,
        image: "",
      });
      expect(removed.status).toBe(200);
      expect(removed.body.response.image).toBe("");
      expect((await stored(user.id)).image).toBe("");
      await vi.waitFor(() => expect(avatarBytes(user.id)).toBeNull());
    });

    describe("a save whose update fails keeps the avatar", () => {
      it.each([
        ["a name with a NUL character", { name: "nul\u0000byte" }],
        [
          "a collection order past the integer range",
          { collectionOrder: [2147483648] },
        ],
        ["a row the database refuses", { name: refuseName }],
      ])("for %s", async (_case, failing) => {
        for (const image of [jpeg("new"), ""]) {
          const user = await createUserWithAvatar("update-fails");
          const before = avatarBytes(user.id);

          const result = await putUser(user, user.id, {
            username: user.username,
            image,
            ...failing,
          });

          expect(result.status).toBe(500);
          // Give an unawaited removal time to land
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(avatarBytes(user.id)).toEqual(before);
          expect((await stored(user.id)).image).toBe(
            `uploads/avatar/${user.id}.jpg`
          );
        }
      });
    });

    it("a refused password change keeps the avatar file on disk", async () => {
      for (const image of [jpeg("new"), ""]) {
        const user = await createUserWithAvatar("refused-password");
        const before = avatarBytes(user.id);

        const result = await putUser(user, user.id, {
          username: user.username,
          image,
          newPassword: NEW_PASSWORD,
          oldPassword: "Wrong-passw0rd",
        });

        expect(result.status).toBe(400);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(avatarBytes(user.id)).toEqual(before);
      }
    });

    it("a save that leaves the avatar out keeps the file and the path", async () => {
      const user = await createUserWithAvatar("omitted");
      const before = avatarBytes(user.id);

      for (const body of [
        { archiveAsPDF: true },
        { locale: "fr" },
        { collectionOrder: [] },
        { image: undefined },
      ]) {
        const result = await putUser(user, user.id, {
          username: user.username,
          ...body,
        });
        expect(result.status).toBe(200);
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(avatarBytes(user.id)).toEqual(before);
      expect(await stored(user.id)).toMatchObject({
        image: `uploads/avatar/${user.id}.jpg`,
        locale: "fr",
        archiveAsPDF: true,
      });
    });

    describe("the 1.5 MB limit", () => {
      const sized = (length: number) => {
        const prefix = "data:image/jpeg;base64,";
        return prefix + "A".repeat(length - prefix.length);
      };

      it("takes an avatar one character under it", async () => {
        const user = await createUserWithAvatar("just-under");

        const result = await updateUserById(user.id, {
          username: user.username,
          image: sized(1572863),
        } as any);

        expect(result.status).toBe(200);
        expect(avatarBytes(user.id)?.length).toBe(
          Buffer.from("A".repeat(1572863 - 23), "base64").length
        );
      });

      it("refuses one at the limit and keeps the old file", async () => {
        const user = await createUserWithAvatar("at-limit");
        const before = avatarBytes(user.id);

        const result = await updateUserById(user.id, {
          username: user.username,
          image: sized(1572864),
          locale: "fr",
        } as any);

        expect(result).toMatchObject({
          status: 400,
          response: "A file larger than 1.5MB was uploaded.",
        });
        expect(avatarBytes(user.id)).toEqual(before);
        expect((await stored(user.id)).locale).toBe("en");
      });
    });

    describe("ids in the address", () => {
      it("reads and saves the caller's own account however the id is written", async () => {
        const user = await createUserWithAvatar("own-id");

        for (const id of [
          `${user.id}`,
          `00${user.id}`,
          `${user.id}.0`,
          ` ${user.id} `,
        ]) {
          expect((await getUser(user, id)).status).toBe(200);
          expect(
            (
              await putUser(user, id, {
                username: user.username,
                name: `named ${id.trim()}`,
              })
            ).status
          ).toBe(200);
        }
      });

      it("refuses another account's id however it is written, and changes nothing", async () => {
        const user = await createUserWithAvatar("caller");
        const other = await createUserWithAvatar("other", "other");
        const before = avatarBytes(other.id);

        for (const id of [
          `${other.id}`,
          `0${other.id}`,
          `${other.id}.0`,
          `${user.id}.5`,
          "-1",
          "Infinity",
        ]) {
          expect((await getUser(user, id)).status).toBe(401);
          const put = await putUser(user, id, {
            username: user.username,
            name: "changed",
            image: "",
          });
          expect(put.status).toBe(401);
        }

        for (const id of ["abc", "0", ""]) {
          expect((await getUser(user, id)).status).toBe(400);
          expect(
            (await putUser(user, id, { username: user.username })).status
          ).toBe(400);
        }

        expect(await stored(user.id)).toMatchObject({ name: "caller" });
        expect(await stored(other.id)).toMatchObject({ name: "other" });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(avatarBytes(other.id)).toEqual(before);
        expect(avatarBytes(user.id)).not.toBeNull();
      });
    });
  }
);
