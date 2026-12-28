import { useCollections } from "@linkwarden/router/collections";
import { CollectionIncludingMembersAndLinkCount } from "@linkwarden/types/global";
import collectionParents from "@/lib/client/collectionParents";

type CollectionsById = Map<number, CollectionIncludingMembersAndLinkCount>;

const NO_COLLECTIONS: CollectionIncludingMembersAndLinkCount[] = [];

// One map per fetched list of collections, shared by every link card on the
// page rather than built again for each.
const maps = new WeakMap<
  CollectionIncludingMembersAndLinkCount[],
  CollectionsById
>();

// The collections the collection `id` sits under, top level first.
export default function useCollectionParents(id: number | undefined) {
  const { data: collections = NO_COLLECTIONS } = useCollections();

  if (id === undefined) return NO_COLLECTIONS;

  let collectionsById = maps.get(collections);
  if (!collectionsById) {
    collectionsById = new Map(collections.map((c) => [c.id as number, c]));
    maps.set(collections, collectionsById);
  }

  return collectionParents(collectionsById, id);
}
