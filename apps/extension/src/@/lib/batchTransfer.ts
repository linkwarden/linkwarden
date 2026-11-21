export const BATCH_STORAGE_KEY = "linkwarden-batch-transfer";
export const BATCH_ALARM_PREFIX = "linkwarden-batch-transfer:";

export type BatchItem = {
  title: string;
  url: string;
  groupName?: string;
  groupColor?: string;
  windowLabel?: string;
};
export type BatchRequest = {
  items: BatchItem[];
  collection: { name: string; id?: number; ownerId?: number };
  tags: { name: string; id?: number }[];
  server: string;
};
export type BatchResult = {
  status: "saved" | "skipped" | "failed";
  message?: string;
};
export type BatchState = BatchRequest & {
  id: string;
  status: "running" | "complete" | "failed";
  results: BatchResult[];
  inFlight?: number;
  scheduledAt: number;
  error?: string;
};
