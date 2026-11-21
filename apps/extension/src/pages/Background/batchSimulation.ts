import {
  SIMULATION_ALARM,
  SIMULATION_STORAGE_KEY,
} from "../../@/lib/batchSimulation";
import type {
  SimulationRequest,
  SimulationState,
} from "../../@/lib/batchSimulation";

export function registerBatchSimulation(browser: typeof chrome) {
  if (!browser.alarms || !browser.runtime.onMessage) return;
  let queue: Promise<void> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
  const read = async (): Promise<SimulationState | undefined> =>
    (await browser.storage.session.get(SIMULATION_STORAGE_KEY))[
      SIMULATION_STORAGE_KEY
    ] as SimulationState | undefined;
  const write = (state: SimulationState) =>
    browser.storage.session.set({ [SIMULATION_STORAGE_KEY]: state });

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (
      !message ||
      !["simulation-start", "simulation-clear"].includes(message.type)
    )
      return;
    void serialize(async () => {
      const current = await read();
      if (message.type === "simulation-clear") {
        if (current?.status === "running")
          throw new Error("A simulation is already running.");
        await browser.storage.session.remove(SIMULATION_STORAGE_KEY);
        return { ok: true };
      }
      if (current?.status === "running")
        throw new Error("A simulation is already running.");
      const request = message.request as SimulationRequest;
      if (
        !request ||
        !Array.isArray(request.items) ||
        request.items.length === 0 ||
        !Number.isFinite(request.delaySeconds) ||
        request.delaySeconds <= 0
      ) {
        throw new Error("Select at least one tab and enter a positive delay.");
      }
      const state: SimulationState = {
        ...request,
        id: crypto.randomUUID(),
        status: "running",
        processed: 0,
      };
      await write(state);
      try {
        await browser.alarms.create(SIMULATION_ALARM, {
          delayInMinutes: request.delaySeconds / 60,
        });
      } catch (error) {
        await write({
          ...state,
          status: "failed",
          error: "Could not schedule the simulated transfer.",
        });
        throw error;
      }
      return { ok: true };
    }).then(sendResponse, (error: unknown) =>
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "Simulation failed.",
      })
    );
    return true;
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== SIMULATION_ALARM) return;
    return serialize(async () => {
      const current = await read();
      if (!current || current.status !== "running") return;
      const processed = current.processed + 1;
      const updated: SimulationState = {
        ...current,
        processed,
        status: processed >= current.items.length ? "complete" : "running",
      };
      await write(updated);
      if (updated.status === "running") {
        try {
          await browser.alarms.create(SIMULATION_ALARM, {
            delayInMinutes: updated.delaySeconds / 60,
          });
        } catch {
          await write({
            ...updated,
            status: "failed",
            error: "Could not schedule the next simulated item.",
          });
        }
      }
    }).catch((error) => console.error("Simulation failed", error));
  });
}
