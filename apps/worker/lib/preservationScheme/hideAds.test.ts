import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Each test starts from a fresh copy of the module, with no lists downloaded,
// and a stand-in for the download
const load = async () => {
  vi.resetModules();
  const { PlaywrightBlocker } = await import("@ghostery/adblocker-playwright");
  const fromLists = vi.spyOn(PlaywrightBlocker, "fromLists");
  const { getAdBlocker } = await import("./hideAds.js");
  return { fromLists, getAdBlocker };
};

const lists = (name: string) => ({ name }) as any;

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

const MINUTE = 60_000;

describe("getAdBlocker", () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("downloads the lists once, for every page that asks at the same time", async () => {
    const { fromLists, getAdBlocker } = await load();
    const download = deferred<any>();
    fromLists.mockReturnValue(download.promise);

    const asked = [getAdBlocker(), getAdBlocker(), getAdBlocker()];
    download.resolve(lists("first"));

    expect(await Promise.all(asked)).toEqual([
      lists("first"),
      lists("first"),
      lists("first"),
    ]);
    expect(await getAdBlocker()).toEqual(lists("first"));
    expect(fromLists).toHaveBeenCalledTimes(1);
  });

  it("goes on without the lists while they can't be downloaded, and tries again after 10 minutes", async () => {
    const { fromLists, getAdBlocker } = await load();
    fromLists.mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));

    expect(await getAdBlocker()).toBeNull();
    expect(await getAdBlocker()).toBeNull();
    expect(fromLists).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0].join(" ")).toContain("getaddrinfo ENOTFOUND");

    vi.setSystemTime(Date.now() + 9 * MINUTE);
    expect(await getAdBlocker()).toBeNull();
    expect(fromLists).toHaveBeenCalledTimes(1);

    fromLists.mockResolvedValue(lists("later"));
    vi.setSystemTime(Date.now() + MINUTE);
    expect(await getAdBlocker()).toEqual(lists("later"));
    expect(fromLists).toHaveBeenCalledTimes(2);
  });

  it("counts a list the server doesn't return as a failed download", async () => {
    const { fromLists, getAdBlocker } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 }))
    );
    fromLists.mockImplementation(async (fetchList: any, urls: string[]) => {
      for (const url of urls) await (await fetchList(url)).text();
      return lists("partial");
    });

    const asked = getAdBlocker();
    // Each list is tried a few times
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await asked).toBeNull();
    expect(logged.mock.calls[0].join(" ")).toContain("404");
    vi.unstubAllGlobals();
  });

  it("gives up on a download that takes longer than a minute, and stops it", async () => {
    const { fromLists, getAdBlocker } = await load();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_, reject) => {
            signals.push(init!.signal!);
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("aborted"))
            );
          })
      )
    );
    fromLists.mockImplementation(async (fetchList: any, urls: string[]) => {
      await Promise.all(urls.map((url) => fetchList(url)));
      return lists("never");
    });

    const asked = getAdBlocker();
    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(await asked).toBeNull();
    expect(logged.mock.calls[0].join(" ")).toContain("timed out");
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    vi.unstubAllGlobals();
  });

  it("downloads the lists again after a day, using the old ones until the new ones are in", async () => {
    const { fromLists, getAdBlocker } = await load();
    fromLists.mockResolvedValue(lists("first"));
    expect(await getAdBlocker()).toEqual(lists("first"));

    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    const download = deferred<any>();
    fromLists.mockReturnValue(download.promise);

    expect(await getAdBlocker()).toEqual(lists("first"));
    expect(await getAdBlocker()).toEqual(lists("first"));
    expect(fromLists).toHaveBeenCalledTimes(2);

    download.resolve(lists("second"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await getAdBlocker()).toEqual(lists("second"));
    expect(fromLists).toHaveBeenCalledTimes(2);
  });

  it("keeps the old lists when the daily download fails", async () => {
    const { fromLists, getAdBlocker } = await load();
    fromLists.mockResolvedValue(lists("first"));
    await getAdBlocker();

    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    fromLists.mockRejectedValue(new Error("503"));
    expect(await getAdBlocker()).toEqual(lists("first"));
    await vi.advanceTimersByTimeAsync(0);

    expect(await getAdBlocker()).toEqual(lists("first"));
    expect(fromLists).toHaveBeenCalledTimes(2);
  });
});
