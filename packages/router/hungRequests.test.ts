import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QueryClient,
  QueryObserver,
  type QueryObserverOptions,
} from "@tanstack/react-query";
import type { MobileAuth } from "@linkwarden/types/global";

vi.mock("./session", () => ({
  useSession: () => ({
    data: { user: { id: 3 } },
    status: "authenticated",
  }),
}));

// Outside of React the hooks hand back their options, to run on a real client
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: (options: unknown) => options,
}));

import { useConfig } from "./config";
import { useUser } from "./user";

const mobileAuth: MobileAuth = {
  instance: "https://example.com",
  session: "mobile-token",
  status: "authenticated",
};

const fetch = vi.fn((_url: string, _init?: RequestInit) => {
  return new Promise<Response>(() => {});
});

let queryClient: QueryClient;
let unsubscribe = () => {};

const start = (options: unknown) => {
  const observer = new QueryObserver(
    queryClient,
    options as QueryObserverOptions
  );
  unsubscribe = observer.subscribe(() => {});
};

beforeEach(() => {
  queryClient = new QueryClient();
  fetch.mockClear();
  vi.stubGlobal("fetch", fetch);
});

afterEach(() => {
  unsubscribe();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe.each([
  ["user", useUser],
  ["config", useConfig],
])("a %s request the server never answers", (key, useHook) => {
  it("is aborted when the app asks again", () => {
    start(useHook(mobileAuth));
    expect(fetch).toHaveBeenCalledTimes(1);

    queryClient.resetQueries({ queryKey: [key] });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(false);
    expect(fetch.mock.calls[1][1]?.headers).toEqual({
      Authorization: "Bearer mobile-token",
    });
  });

  it("is still sent without options on the web", () => {
    start(useHook());

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toBeUndefined();
  });
});
