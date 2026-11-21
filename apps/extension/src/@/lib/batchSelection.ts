import type { BatchState } from "./batchTransfer";
import { deduplicationKey } from "./tabCollector";
import type { CollectedTab } from "./tabCollector";

/** Preserve a fresh picker's selection; select only known-unsent items for an observed stopped batch. */
export function selectionAfterBatch(
  batch: BatchState,
  tabs: CollectedTab[],
  observed: boolean
): Set<number> | undefined {
  if (!observed || batch.status === "running") return undefined;
  if (batch.status === "complete") return new Set();
  const firstUnsent =
    batch.results.length + (batch.inFlight === undefined ? 0 : 1);
  const urls = new Set(
    batch.items.slice(firstUnsent).map((item) => deduplicationKey(item.url))
  );
  return new Set(
    tabs
      .filter((tab) => {
        const key = deduplicationKey(tab.url);
        return key !== null && urls.has(key);
      })
      .map((tab) => tab.id)
  );
}
