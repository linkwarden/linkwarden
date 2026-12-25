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
import { planFolders } from "../../@/lib/folderPlan";
import { prepareNextCollection } from "./prepareCollections";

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
  const pendingPreparation = (state: BatchState) => {
    const preparation = state.preparation;
    return preparation &&
      preparation.collectionIds.length < preparation.steps.length
      ? preparation
      : undefined;
  };
  const alarmName = (state: BatchState) => {
    const preparation = pendingPreparation(state);
    const step = preparation
      ? `folders:${preparation.collectionIds.length}`
      : state.results.length;
    return `${BATCH_ALARM_PREFIX}${state.id}:${step}`;
  };
  const schedule = async (state: BatchState) => {
    try {
      await browser.alarms.create(alarmName(state), { when: Date.now() + 10 });
    } catch {
      await write({
        ...state,
        status: "failed",
        error: pendingPreparation(state)
          ? "Could not schedule collection preparation. No links were sent."
          : "Could not schedule the next link.",
      });
    }
  };

  const advance = async (state: BatchState, previousAlarm: string) => {
    await write(state);
    await browser.alarms.clear(previousAlarm).catch(() => undefined);
    if (state.status === "running") await schedule(state);
  };
  const stopPreparation = (
    state: BatchState,
    alarm: string,
    reason: string
  ) => {
    const preparation = pendingPreparation(state)!;
    const path = preparation.steps[preparation.collectionIds.length].path;
    return advance(
      {
        ...state,
        status: "failed",
        error: `Could not prepare “${path}”. ${reason} No links were sent.`,
      },
      alarm
    );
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
          if (pendingPreparation(current)) {
            await stopPreparation(
              current,
              alarmName(current),
              "Collection preparation was interrupted. Check whether the collection already exists before retrying."
            );
            return { ok: true };
          }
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
      const plan =
        request.source === "bookmarks" && request.preserveFolderStructure
          ? planFolders(request.collection.name, request.items)
          : undefined;
      const state: BatchState = {
        ...request,
        preparation:
          plan && plan.steps.length > 1
            ? { ...plan, collectionIds: [] }
            : undefined,
        id: crypto.randomUUID(),
        status: "running",
        results: [],
        scheduledAt: Date.now(),
      };
      await write(state);
      await schedule(state);
      return { ok: true };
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
      const preparation = pendingPreparation(current);
      if (preparation?.inFlight) {
        await stopPreparation(
          current,
          alarm.name,
          "Collection preparation was interrupted. Check whether the collection already exists before retrying."
        );
        return;
      }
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
          if (preparation)
            await stopPreparation(
              current,
              alarm.name,
              "Linkwarden configuration changed or is missing."
            );
          else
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
          if (preparation)
            await stopPreparation(
              current,
              alarm.name,
              "Could not schedule recovery."
            );
          else
            await write({
              ...current,
              status: "failed",
              error:
                "Could not schedule recovery. Remaining links were not sent.",
            });
          return;
        }
        if (preparation) {
          await write({
            ...current,
            preparation: { ...preparation, inFlight: true },
          });
          let prepared;
          try {
            prepared = await prepareNextCollection(
              current,
              preparation,
              config
            );
          } catch (error) {
            await stopPreparation(
              current,
              alarm.name,
              error instanceof Error
                ? error.message
                : "Collection preparation failed."
            );
            return;
          }
          await advance(
            { ...current, preparation: prepared, scheduledAt: Date.now() },
            alarm.name
          );
          return;
        }
        await write({ ...current, inFlight: index });
        const item = current.items[index];
        const prepared = current.preparation;
        const destination = prepared?.destinations[index];
        const collection =
          prepared && destination !== undefined
            ? {
                id: prepared.collectionIds[destination],
                name: prepared.steps[destination].name,
              }
            : current.collection;
        try {
          const response = await postLinkFetch(
            config.baseUrl,
            {
              url: item.url,
              name: item.title,
              description: item.title,
              collection,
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
      await advance(updated, alarm.name);
    }).catch((error) => console.error("Batch transfer failed", error));
  });
}
