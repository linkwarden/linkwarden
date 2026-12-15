import type { FolderPlan, FolderSegment } from "./folderPlan";

export const BATCH_STORAGE_KEY = "linkwarden-batch-transfer";
export const BATCH_ALARM_PREFIX = "linkwarden-batch-transfer:";

export type BatchItem = {
  title: string;
  url: string;
  groupName?: string;
  groupColor?: string;
  windowLabel?: string;
  folderPath?: string;
  folders?: FolderSegment[];
};
export type BatchRequest = {
  pickerId: string;
  source?: "bookmarks";
  preserveFolderStructure?: boolean;
  items: BatchItem[];
  collection: { name: string; id?: number; ownerId?: number };
  tags: { name: string; id?: number }[];
  server: string;
  credentialFingerprint: string;
};
export type BatchResult = {
  status: "saved" | "skipped" | "failed";
  message?: string;
};
export type CollectionRef = {
  id: number;
  parentId: number | null;
  name: string;
  ownerId: number;
};

export type FolderPreparation = FolderPlan & {
  collectionIds: number[];
  existing?: CollectionRef[];
  inFlight?: boolean;
};

export type BatchState = BatchRequest & {
  id: string;
  status: "running" | "complete" | "failed";
  results: BatchResult[];
  preparation?: FolderPreparation;
  inFlight?: number;
  scheduledAt: number;
  error?: string;
};

/** A newly opened window restores active transfers and results that need attention. */
export function restoreBatch(
  batch: BatchState | undefined
): BatchState | undefined {
  if (
    batch?.status !== "complete" ||
    batch.results.some((result) => result.status === "failed")
  )
    return batch;
}

/** A stopped batch can retain the index of a request whose outcome is unknown. */
export function interruptedBatchItem(batch: BatchState): BatchItem | undefined {
  if (batch.status === "failed" && batch.inFlight !== undefined)
    return batch.items[batch.inFlight];
}

export async function fingerprintCredential(apiKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(apiKey);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0")
  ).join("");
}
