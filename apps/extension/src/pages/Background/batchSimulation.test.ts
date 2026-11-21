import { describe, expect, it, vi } from "vitest";
import {
  SIMULATION_ALARM,
  SIMULATION_STORAGE_KEY,
} from "../../@/lib/batchSimulation";
import { registerBatchSimulation } from "./batchSimulation";

describe("background simulation", () => {
  it("processes an adjustable-delay batch once and blocks overlapping starts", async () => {
    let onMessage!: (
      message: unknown,
      sender: unknown,
      respond: (value: unknown) => void
    ) => void;
    let onAlarm!: (alarm: { name: string }) => void;
    let state: unknown;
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
        onAlarm: {
          addListener: (fn: typeof onAlarm) => {
            onAlarm = fn;
          },
        },
      },
      storage: {
        session: {
          get: vi.fn(async () => ({ [SIMULATION_STORAGE_KEY]: state })),
          set: vi.fn(async (value: Record<string, unknown>) => {
            state = value[SIMULATION_STORAGE_KEY];
          }),
          remove: vi.fn(async () => {
            state = undefined;
          }),
        },
      },
    } as unknown as typeof chrome;
    registerBatchSimulation(browser);
    const request = {
      items: [
        { title: "One", url: "https://one.test" },
        { title: "Two", url: "https://two.test" },
      ],
      collection: { name: "Test" },
      tags: [],
      server: "",
      delaySeconds: 5,
    };
    const send = (message: unknown) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) =>
        onMessage(message, {}, (value) =>
          resolve(value as { ok: boolean; error?: string })
        )
      );
    expect(await send({ type: "simulation-start", request })).toEqual({
      ok: true,
    });
    expect(create).toHaveBeenCalledWith(SIMULATION_ALARM, {
      delayInMinutes: 5 / 60,
    });
    expect((await send({ type: "simulation-start", request })).ok).toBe(false);
    onAlarm({ name: SIMULATION_ALARM });
    await vi.waitFor(() =>
      expect(state).toMatchObject({ status: "running", processed: 1 })
    );
    // Re-register listeners as if the background event page was unloaded.
    registerBatchSimulation(browser);
    onAlarm({ name: SIMULATION_ALARM });
    await vi.waitFor(() =>
      expect(state).toMatchObject({ status: "complete", processed: 2 })
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(await send({ type: "simulation-clear" })).toEqual({ ok: true });
    expect(state).toBeUndefined();
  });
});
