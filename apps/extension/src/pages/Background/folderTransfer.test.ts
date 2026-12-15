import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BATCH_STORAGE_KEY,
  fingerprintCredential,
  type BatchState,
} from "../../@/lib/batchTransfer";
import { getConfig } from "../../@/lib/config";
import {
  getCollections,
  type ResponseCollections,
} from "../../@/lib/actions/collections";
import { postLinkFetch } from "../../@/lib/actions/links";
import { registerBatchTransfer } from "./batchTransfer";

vi.mock("../../@/lib/config", () => ({ getConfig: vi.fn() }));
vi.mock("../../@/lib/actions/collections", () => ({ getCollections: vi.fn() }));
vi.mock("../../@/lib/actions/links", () => ({ postLinkFetch: vi.fn() }));

const baseUrl = "https://server.test";
const collection = (
  id: number,
  parentId: number | null,
  name: string,
  ownerId: number
) => ({ id, parentId, name, ownerId }) as ResponseCollections;

const currentCollections = [
  collection(9, null, "Unorganized", 99),
  collection(10, null, "Unorganized", 1),
  collection(20, 10, "Games", 1),
];

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getConfig).mockResolvedValue({
    baseUrl,
    apiKey: "key",
    defaultCollection: "Unorganized",
    syncBookmarks: false,
  });
  vi.mocked(getCollections).mockResolvedValue({
    data: { response: currentCollections },
  } as Awaited<ReturnType<typeof getCollections>>);
  vi.mocked(postLinkFetch).mockImplementation(async () => new Response("{}"));
});

afterEach(() => vi.unstubAllGlobals());

async function harness(preserveFolderStructure = true) {
  let state: BatchState | undefined;
  let listener!: (
    message: unknown,
    sender: unknown,
    respond: (response: unknown) => void
  ) => void;
  let alarm!: (event: { name: string }) => Promise<void>;
  const create = vi.fn().mockResolvedValue(undefined);
  const browser = {
    runtime: {
      onMessage: {
        addListener: (fn: typeof listener) => {
          listener = fn;
        },
      },
    },
    alarms: {
      create,
      clear: vi.fn().mockResolvedValue(true),
      onAlarm: {
        addListener: (fn: typeof alarm) => {
          alarm = fn;
        },
      },
    },
    storage: {
      session: {
        get: async () => ({ [BATCH_STORAGE_KEY]: state }),
        set: async (value: Record<string, BatchState>) => {
          state = value[BATCH_STORAGE_KEY];
        },
      },
    },
  } as unknown as typeof chrome;
  registerBatchTransfer(browser);
  const send = (message: unknown) =>
    new Promise((resolve) => listener(message, {}, resolve));
  expect(
    await send({
      type: "batch-start",
      request: {
        source: "bookmarks",
        preserveFolderStructure,
        pickerId: "picker",
        server: baseUrl,
        credentialFingerprint: await fingerprintCredential("key"),
        collection: { name: "Unorganized" },
        tags: [{ name: "Test" }],
        items: [
          {
            title: "ARK",
            url: "https://ark.test",
            folders: [
              { id: "games", name: "Games" },
              { id: "ark", name: "ARK" },
            ],
          },
          { title: "Root", url: "https://root.test", folders: [] },
        ],
      },
    })
  ).toEqual({ ok: true });
  return {
    step: () => alarm({ name: create.mock.lastCall![0] as string }),
    state: () => state,
  };
}

describe("folder preparation in the batch sender", () => {
  it("reuses the owner's destination and existing parents, then saves links by collection ID", async () => {
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith("/users/me"))
        return Response.json({ response: { id: 1 } });
      expect(options.method).toBe("POST");
      expect(JSON.parse(String(options.body))).toEqual({
        name: "ARK",
        parentId: 20,
      });
      return Response.json({ response: { id: 30 } });
    });
    vi.stubGlobal("fetch", fetch);
    const batch = await harness();
    for (let i = 0; i < 3; i++) {
      await batch.step();
      expect(postLinkFetch).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    await batch.step();
    await batch.step();
    expect(postLinkFetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(postLinkFetch).mock.calls[0][1]).toMatchObject({
      url: "https://ark.test",
      collection: { id: 30, name: "ARK" },
      tags: [{ name: "Test" }],
    });
    expect(vi.mocked(postLinkFetch).mock.calls[1][1]).toMatchObject({
      url: "https://root.test",
      collection: { id: 10, name: "Unorganized" },
    });
    expect(batch.state()?.status).toBe("complete");
  });

  it("reports the failed path and sends zero links if a collection write is rejected", async () => {
    const fetch = vi.fn(async (url: string) =>
      url.endsWith("/users/me")
        ? Response.json({ response: { id: 1 } })
        : Response.json({ response: "Not authorized." }, { status: 403 })
    );
    vi.stubGlobal("fetch", fetch);
    const batch = await harness();
    for (let i = 0; i < 4; i++) await batch.step();
    expect(batch.state()).toMatchObject({
      status: "failed",
      results: [],
      error: expect.stringContaining("Unorganized / Games / ARK"),
    });
    expect(batch.state()?.error).toContain("No links were sent.");
    expect(postLinkFetch).not.toHaveBeenCalled();
  });

  it("sends directly to the chosen collection when folder preservation is off", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const batch = await harness(false);
    await batch.step();
    await batch.step();
    expect(getCollections).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      vi.mocked(postLinkFetch).mock.calls.map((call) => call[1].collection)
    ).toEqual([{ name: "Unorganized" }, { name: "Unorganized" }]);
  });
});
