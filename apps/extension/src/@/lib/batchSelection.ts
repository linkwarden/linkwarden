import { interruptedBatchItem, type BatchState } from "./batchTransfer";
import {
  deduplicationKey,
  type LinkId,
  type PickerLink,
} from "./linkSelection";

/** Only the picker that submitted a batch updates its selection automatically. */
export function selectionAfterBatch<Id extends LinkId>(
  batch: BatchState,
  links: PickerLink<Id>[],
  pickerId: string
): Set<Id> | undefined {
  if (batch.pickerId !== pickerId || batch.status === "running") return;
  return batch.status === "complete" ? new Set() : unsentLinkIds(batch, links);
}

export function unsentLinkIds<Id extends LinkId>(
  batch: BatchState,
  links: PickerLink<Id>[]
): Set<Id> {
  const firstUnsent =
    batch.results.length + (interruptedBatchItem(batch) ? 1 : 0);
  const urls = new Set(
    batch.items.slice(firstUnsent).map((item) => deduplicationKey(item.url))
  );
  return new Set(
    links
      .filter((link) => {
        const key = deduplicationKey(link.url);
        return key !== null && urls.has(key);
      })
      .map((link) => link.id)
  );
}
