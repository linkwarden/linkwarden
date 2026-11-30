import { describe, expect, it } from "vitest";
import { selectionAfterBatch } from "./batchSelection";
import { restoreBatch, type BatchState } from "./batchTransfer";
import type { CollectedTab } from "./tabCollector";

describe("selection after a batch", () => {
  const tabs = ["https://a.test", "https://b.test", "https://c.test/"].map(
    (url, index) => ({
      id: index + 1,
      windowId: 1,
      index,
      groupId: -1,
      title: url,
      url,
    })
  ) as CollectedTab[];
  const batch: BatchState = {
    id: "batch",
    pickerId: "sender",
    status: "failed",
    results: [{ status: "saved" }],
    inFlight: 1,
    scheduledAt: 0,
    items: tabs.map(({ url }) => ({ title: "", url: url!.replace(/\/$/, "") })),
    collection: { name: "Default" },
    tags: [],
    server: "https://server",
    credentialFingerprint: "hash",
  };
  it.each(["complete", "failed"] as const)(
    "leaves an observing picker's selection untouched when the batch is %s",
    (status) => {
      expect(
        selectionAfterBatch({ ...batch, status: "running" }, tabs, "observer")
      ).toBeUndefined();
      expect(
        selectionAfterBatch({ ...batch, status }, tabs, "observer")
      ).toBeUndefined();
    }
  );
  it("selects only items never attempted after an interrupted request", () => {
    expect([...selectionAfterBatch(batch, tabs, "sender")!]).toEqual([3]);
  });
  it("hides previous successes on reopen while restoring running or failed transfers", () => {
    const success: BatchState = {
      ...batch,
      status: "complete",
      results: [{ status: "saved" }, { status: "skipped" }],
    };
    expect(restoreBatch(success)).toBeUndefined();
    const partial = { ...success, results: [{ status: "failed" as const }] };
    expect(restoreBatch(partial)).toBe(partial);
    const running = { ...batch, status: "running" as const };
    expect(restoreBatch(running)).toBe(running);
    expect(restoreBatch(batch)).toBe(batch);
  });

  it("clears the submitted selection after completion", () => {
    expect([
      ...selectionAfterBatch({ ...batch, status: "complete" }, tabs, "sender")!,
    ]).toEqual([]);
  });
});
