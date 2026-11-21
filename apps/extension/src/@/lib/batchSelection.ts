import { interruptedBatchItem, type BatchState } from "./batchTransfer";
import { deduplicationKey } from "./tabCollector";
import type { CollectedTab } from "./tabCollector";

/** Only the picker that submitted a batch updates its selection automatically. */
export function selectionAfterBatch(
  batch: BatchState,
  tabs: CollectedTab[],
  pickerId: string
): Set<number> | undefined {
  if (batch.pickerId !== pickerId || batch.status === "running") return;
  return batch.status === "complete" ? new Set() : unsentTabIds(batch, tabs);
}

export function unsentTabIds(
  batch: BatchState,
  tabs: CollectedTab[]
): Set<number> {
  const firstUnsent =
    batch.results.length + (interruptedBatchItem(batch) ? 1 : 0);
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
