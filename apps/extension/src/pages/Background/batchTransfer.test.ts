import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BATCH_STORAGE_KEY,
  fingerprintCredential,
  interruptedBatchItem,
  type BatchState,
} from "../../@/lib/batchTransfer";
import { registerBatchTransfer } from "./batchTransfer";
import { getConfig } from "../../@/lib/config";
import { postLinkFetch } from "../../@/lib/actions/links";

vi.mock("../../@/lib/config", () => ({ getConfig: vi.fn() }));
vi.mock("../../@/lib/actions/links", () => ({ postLinkFetch: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getConfig).mockResolvedValue({
    baseUrl: "https://server.test",
    apiKey: "key",
    defaultCollection: "Unorganized",
    syncBookmarks: false,
  });
});

describe("background batch transfer", () => {
  it("saves sequentially, reports duplicates and failures, and blocks another batch", async () => {
    let onMessage!: (
      message: unknown,
      sender: unknown,
      respond: (value: unknown) => void
    ) => void;
    let onAlarm!: (alarm: { name: string }) => Promise<void>;
    let state: BatchState | undefined;
    const create = vi.fn().mockResolvedValue(undefined);
    const browser = {
      runtime: {
        onMessage: {
          addListener: (fn: typeof onMessage) => {
            onMessage = fn;
          },
        },
      },
      alarms: {
        create,
        get: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(true),
        onAlarm: {
          addListener: (fn: typeof onAlarm) => {
            onAlarm = fn;
          },
        },
      },
      storage: {
        session: {
          get: vi.fn(async () => ({ [BATCH_STORAGE_KEY]: state })),
          set: vi.fn(async (value: Record<string, unknown>) => {
            state = value[BATCH_STORAGE_KEY] as BatchState;
          }),
          remove: vi.fn(async () => {
            state = undefined;
          }),
        },
      },
    } as unknown as typeof chrome;
    registerBatchTransfer(browser);
    const request = {
      pickerId: "sender",
      items: [
        { title: "One", url: "https://one.test" },
        { title: "Two", url: "https://two.test" },
        { title: "Three", url: "https://three.test" },
        { title: "Four", url: "https://four.test" },
      ],
      collection: { name: "Test" },
      tags: [{ name: "Research" }],
      server: "https://server.test",
      credentialFingerprint: await fingerprintCredential("key"),
    };
    const send = (message: unknown) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) =>
        onMessage(message, {}, (value) =>
          resolve(value as { ok: boolean; error?: string })
        )
      );
    expect(await send({ type: "batch-start", request })).toMatchObject({
      ok: true,
    });
    expect((await send({ type: "batch-start", request })).ok).toBe(false);
    vi.mocked(postLinkFetch)
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ response: "Link already exists" }), {
          status: 409,
        })
      )
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(new Response("{}", { status: 500 }));
    for (let index = 0; index < 4; index++) {
      const name = create.mock.calls.at(-1)![0] as string;
      await onAlarm({ name });
    }
    expect(state).toMatchObject({
      status: "complete",
      results: [
        { status: "saved" },
        { status: "skipped" },
        { status: "failed" },
        { status: "failed" },
      ],
    });
    expect(postLinkFetch).toHaveBeenCalledTimes(4);
    expect(vi.mocked(postLinkFetch).mock.calls[0][1]).toMatchObject({
      url: "https://one.test",
      collection: { name: "Test" },
      tags: [{ name: "Research" }],
    });
    expect(await send({ type: "batch-clear" })).toEqual({ ok: true });
    expect(state).toBeUndefined();

    expect(await send({ type: "batch-start", request })).toMatchObject({
      ok: true,
    });
    vi.mocked(getConfig).mockResolvedValueOnce({
      baseUrl: "https://server.test",
      apiKey: "other-key",
      defaultCollection: "Unorganized",
      syncBookmarks: false,
    });
    await onAlarm({ name: create.mock.calls.at(-1)![0] as string });
    expect(state).toMatchObject({ status: "failed", results: [] });
    expect(postLinkFetch).toHaveBeenCalledTimes(4);
    expect(await send({ type: "batch-clear" })).toEqual({ ok: true });

    expect(await send({ type: "batch-start", request })).toEqual({ ok: true });
    state!.results = [{ status: "saved" }];
    state!.inFlight = 1;
    state!.scheduledAt = Date.now() - 5_001;
    expect(await send({ type: "batch-check" })).toEqual({ ok: true });
    expect(state).toMatchObject({ pickerId: "sender", status: "failed" });
    expect(interruptedBatchItem(state!)).toEqual(request.items[1]);
    expect(postLinkFetch).toHaveBeenCalledTimes(4);
    expect(await send({ type: "batch-clear" })).toEqual({ ok: true });

    // An interrupted in-flight request has an uncertain server outcome and is never retried.
    expect(await send({ type: "batch-start", request })).toMatchObject({
      ok: true,
    });
    state!.inFlight = 0;
    const watchdog = create.mock.calls.at(-1)![0] as string;
    await onAlarm({ name: watchdog });
    expect(state).toMatchObject({
      results: [
        {
          status: "failed",
          message: expect.stringContaining("may have received"),
        },
      ],
    });
    expect(postLinkFetch).toHaveBeenCalledTimes(4);
  });
  it("rejects a missing configuration before processing", async () => {
    vi.mocked(getConfig).mockResolvedValue({
      baseUrl: "",
      apiKey: "",
      defaultCollection: "Unorganized",
      syncBookmarks: false,
    });
    let listener!: (
      message: unknown,
      sender: unknown,
      respond: (value: unknown) => void
    ) => void;
    const browser = {
      runtime: {
        onMessage: {
          addListener: (fn: typeof listener) => {
            listener = fn;
          },
        },
      },
      alarms: { onAlarm: { addListener: vi.fn() } },
      storage: { session: { get: vi.fn().mockResolvedValue({}) } },
    } as unknown as typeof chrome;
    registerBatchTransfer(browser);
    const result = await new Promise<{ ok: boolean; error: string }>(
      (resolve) =>
        listener(
          {
            type: "batch-start",
            request: { items: [{ title: "A", url: "https://example.com" }] },
          },
          {},
          (value) => resolve(value as { ok: boolean; error: string })
        )
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Configure");
    expect(postLinkFetch).not.toHaveBeenCalled();
  });
});
