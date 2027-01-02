import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

let queryClient: QueryClient;

vi.mock("./session", () => ({ useSession: vi.fn() }));

// Outside of React the hooks hand back their options, so the mutation's
// callbacks can be run directly against a real query cache
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useMutation: (options: unknown) => options,
  useQueryClient: () => queryClient,
}));

import { useAddLink } from "./links";

const addTo = async (collectionId: number) => {
  const { onMutate } = useAddLink({}) as unknown as {
    onMutate: (link: unknown) => Promise<unknown>;
  };
  await onMutate({
    url: "https://example.com",
    collection: { id: collectionId },
  });
  return queryClient.getQueryData(["dashboardData"]) as {
    links: unknown[];
    collectionLinks: Record<number, unknown[]>;
  };
};

describe("useAddLink", () => {
  beforeEach(() => {
    queryClient = new QueryClient();
    queryClient.setQueryData(["user"], { id: 1 });
    queryClient.setQueryData(
      ["collections"],
      [
        { id: 10, name: "shown", ownerId: 1, isHidden: false },
        { id: 11, name: "hidden", ownerId: 1, isHidden: true },
        { id: 12, name: "shared", ownerId: 2, isHidden: true },
      ]
    );
    queryClient.setQueryData(["dashboardData"], {
      links: [],
      collectionLinks: { 11: [] },
    });
  });

  it("shows a new link on the dashboard right away", async () => {
    expect((await addTo(10)).links).toHaveLength(1);
  });

  it("only shows it in the collection's own section when the user hid the collection", async () => {
    const dashboard = await addTo(11);
    expect(dashboard.links).toHaveLength(0);
    expect(dashboard.collectionLinks[11]).toHaveLength(1);
  });

  it("only adds it to the hidden collection's own list", async () => {
    const lists = {
      all: ["links", { params: "sort=0" }],
      collection: ["links", { params: "sort=0&collectionId=11" }],
      other: ["links", { params: "sort=0&collectionId=10" }],
    };
    for (const key of Object.values(lists))
      queryClient.setQueryData(key, { pages: [{ links: [] }] });

    await addTo(11);

    const count = (key: unknown[]) =>
      (queryClient.getQueryData(key) as any).pages[0].links.length;
    expect(count(lists.all)).toBe(0);
    expect(count(lists.other)).toBe(0);
    expect(count(lists.collection)).toBe(1);
  });

  it("shows it when the collection was hidden by someone else", async () => {
    expect((await addTo(12)).links).toHaveLength(1);
  });
});
