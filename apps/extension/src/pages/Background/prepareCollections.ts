import { getCollections } from "../../@/lib/actions/collections";
import type {
  BatchState,
  CollectionRef,
  FolderPreparation,
} from "../../@/lib/batchTransfer";
import type { configType } from "../../@/lib/validators/config";

async function requestId(
  config: configType,
  path: string,
  signal: AbortSignal,
  collection?: { name: string; parentId?: number }
): Promise<number> {
  const response = await fetch(config.baseUrl + path, {
    method: collection ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      ...(collection && { "Content-Type": "application/json" }),
    },
    body: collection ? JSON.stringify(collection) : undefined,
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof body?.response === "string"
        ? body.response
        : `HTTP ${response.status}`
    );
  const id = body?.response?.id;
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error("Linkwarden did not return a valid ID.");
  return id;
}

function matchingCollection(
  existing: CollectionRef[],
  name: string,
  parentId: number | null,
  ownerId?: number
): number | undefined {
  const matches = existing.filter(
    (collection) =>
      collection.parentId === parentId &&
      collection.name === name &&
      (ownerId === undefined || collection.ownerId === ownerId)
  );
  if (matches.length > 1)
    throw new Error(
      "More than one collection has this name under the same parent."
    );
  return matches[0]?.id;
}

/** Resolve one destination per alarm, saving its ID before proceeding. */
export async function prepareNextCollection(
  batch: BatchState,
  preparation: FolderPreparation,
  config: configType
): Promise<FolderPreparation> {
  const signal = AbortSignal.timeout(25000);
  const step = preparation.steps[preparation.collectionIds.length];
  let existing = preparation.existing;
  let id: number;
  if (step.parent === -1) {
    const [response, ownerId] = await Promise.all([
      getCollections(config.baseUrl, config.apiKey, signal),
      batch.collection.id
        ? undefined
        : requestId(config, "/api/v1/users/me", signal),
    ]);
    existing = response.data.response.map(
      ({ id, parentId, name, ownerId }) => ({
        id,
        parentId,
        name,
        ownerId,
      })
    );
    if (batch.collection.id) {
      if (!existing.some((collection) => collection.id === batch.collection.id))
        throw new Error("The selected collection is no longer accessible.");
      id = batch.collection.id;
    } else {
      id =
        matchingCollection(existing, step.name, null, ownerId) ??
        (await requestId(config, "/api/v1/collections", signal, {
          name: step.name,
        }));
    }
  } else {
    const parentId = preparation.collectionIds[step.parent];
    id =
      matchingCollection(existing ?? [], step.name, parentId) ??
      (await requestId(config, "/api/v1/collections", signal, {
        name: step.name,
        parentId,
      }));
  }

  const collectionIds = [...preparation.collectionIds, id];
  return {
    ...preparation,
    collectionIds,
    existing:
      collectionIds.length < preparation.steps.length ? existing : undefined,
    inFlight: undefined,
  };
}
