import {
  BATCH_ALARM_PREFIX,
  BATCH_STORAGE_KEY,
  fingerprintCredential,
} from "../../@/lib/batchTransfer";
import type {
  BatchRequest,
  BatchResult,
  BatchState,
} from "../../@/lib/batchTransfer";
import { getConfig } from "../../@/lib/config";
import { postLinkFetch } from "../../@/lib/actions/links";
import { bookmarkableUrl } from "../../@/lib/bookmarkableUrl";

export function registerBatchTransfer(browser: typeof chrome) {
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
  const read = async (): Promise<BatchState | undefined> =>
    (await browser.storage.session.get(BATCH_STORAGE_KEY))[
      BATCH_STORAGE_KEY
    ] as BatchState | undefined;
  const write = (state: BatchState) =>
    browser.storage.session.set({ [BATCH_STORAGE_KEY]: state });
  const alarmName = (state: BatchState) =>
    `${BATCH_ALARM_PREFIX}${state.id}:${state.results.length}`;
  const schedule = async (state: BatchState) => {
    try {
      await browser.alarms.create(alarmName(state), { when: Date.now() + 10 });
    } catch {
      await write({
        ...state,
        status: "failed",
        error: "Could not schedule the next link.",
      });
    }
  };

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (
      !message ||
      !["batch-start", "batch-clear", "batch-check"].includes(message.type)
    )
      return;
    void serialize(async () => {
      const current = await read();
      if (message.type === "batch-check") {
        if (
          current?.status === "running" &&
          Date.now() - current.scheduledAt > 5000 &&
          !(await browser.alarms.get(alarmName(current)))
        ) {
          await write({
            ...current,
            status: "failed",
            error:
              current.inFlight !== undefined
                ? "Transfer interrupted. The in-progress link may have reached the server; remaining links were not sent."
                : "Transfer interrupted. Remaining links were not sent.",
          });
        }
        return { ok: true };
      }
      if (message.type === "batch-clear") {
        if (current?.status === "running")
          throw new Error("A transfer is already running.");
        await browser.storage.session.remove(BATCH_STORAGE_KEY);
        return { ok: true };
      }
      if (current?.status === "running")
        throw new Error("A transfer is already running.");
      const request = message.request as BatchRequest;
      if (
        !request ||
        !Array.isArray(request.items) ||
        request.items.length === 0 ||
        request.items.some((item) => !bookmarkableUrl(item.url))
      )
        throw new Error("Select at least one valid link.");
      const config = await getConfig();
      if (!config.baseUrl || !config.apiKey)
        throw new Error(
          "Configure the Linkwarden server and API key in the extension settings first."
        );
      if (
        request.server !== config.baseUrl ||
        request.credentialFingerprint !==
          (await fingerprintCredential(config.apiKey))
      )
        throw new Error(
          "The server configuration changed. Reopen the picker and try again."
        );
      const state: BatchState = {
        ...request,
        id: crypto.randomUUID(),
        status: "running",
        results: [],
        scheduledAt: Date.now(),
      };
      await write(state);
      await schedule(state);
      return { ok: true, batchId: state.id };
    }).then(sendResponse, (error: unknown) =>
      sendResponse({
        ok: false,
        error:
          error instanceof Error ? error.message : "Could not start transfer.",
      })
    );
    return true;
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    if (!alarm.name.startsWith(BATCH_ALARM_PREFIX)) return;
    return serialize(async () => {
      const current = await read();
      if (
        !current ||
        current.status !== "running" ||
        alarm.name !== alarmName(current)
      )
        return;
      const index = current.results.length;
      let result: BatchResult;
      if (current.inFlight === index) {
        result = {
          status: "failed",
          message:
            "Transfer was interrupted. The server may have received this link.",
        };
      } else {
        const config = await getConfig().catch(() => undefined);
        if (
          !config?.baseUrl ||
          !config.apiKey ||
          config.baseUrl !== current.server ||
          current.credentialFingerprint !==
            (await fingerprintCredential(config.apiKey))
        ) {
          await write({
            ...current,
            status: "failed",
            error:
              "Linkwarden configuration changed or is missing. Remaining links were not sent.",
          });
          return;
        }
        try {
          await browser.alarms.create(alarmName(current), {
            delayInMinutes: 0.5,
          });
        } catch {
          await write({
            ...current,
            status: "failed",
            error:
              "Could not schedule recovery. Remaining links were not sent.",
          });
          return;
        }
        await write({ ...current, inFlight: index });
        const item = current.items[index];
        try {
          const response = await postLinkFetch(
            config.baseUrl,
            {
              url: item.url,
              name: item.title,
              description: item.title,
              collection: current.collection,
              tags: current.tags,
            },
            config.apiKey,
            AbortSignal.timeout(25000)
          );
          if (response.ok) result = { status: "saved" };
          else {
            const body = await response.json().catch(() => null);
            const message =
              typeof body?.response === "string"
                ? body.response
                : `HTTP ${response.status}`;
            result =
              response.status === 409 && message === "Link already exists"
                ? { status: "skipped", message }
                : { status: "failed", message };
          }
        } catch {
          result = {
            status: "failed",
            message:
              "Request failed or timed out. The server may have received this link.",
          };
        }
      }
      const results = [...current.results, result];
      const updated: BatchState = {
        ...current,
        inFlight: undefined,
        results,
        scheduledAt: Date.now(),
        status: results.length >= current.items.length ? "complete" : "running",
      };
      await write(updated);
      await browser.alarms.clear(alarm.name).catch(() => undefined);
      if (updated.status === "running") await schedule(updated);
    }).catch((error) => console.error("Batch transfer failed", error));
  });
}
