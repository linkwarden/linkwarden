import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getStartupState } from "./startup";

const never = () => new Promise<object>(() => {});
const fails = () => Promise.reject(new Error("Network request failed"));
const answers = (data: object) => () => Promise.resolve(data);

let client: QueryClient;
let unsubscribe: (() => void)[];

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  unsubscribe = [];
});

afterEach(() => {
  unsubscribe.forEach((stop) => stop());
  client.clear();
});

const watchConfig = (config: () => Promise<object>) => {
  const query = new QueryObserver(client, {
    queryKey: ["config", "https://example.com"],
    queryFn: config,
  });
  unsubscribe.push(query.subscribe(() => {}));

  return query;
};

// Same options as useConfig and useUser, which has placeholder data
const open = async (
  config: () => Promise<object>,
  user: () => Promise<object>
) => {
  const configQuery = watchConfig(config);
  const userQuery = new QueryObserver(client, {
    queryKey: ["user"],
    queryFn: user,
    placeholderData: {},
  });

  unsubscribe.push(userQuery.subscribe(() => {}));
  await settle();

  return (timedOut = false) =>
    getStartupState({
      config: configQuery.getCurrentResult(),
      user: userQuery.getCurrentResult(),
      timedOut,
    });
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("opening the app while signed in", () => {
  it("opens the tabs once the server answers", async () => {
    const state = await open(answers({}), answers({ id: 1 }));

    expect(state()).toBe("ready");
  });

  it("stops waiting for a server that never answers", async () => {
    const state = await open(never, never);

    expect(state()).toBe("loading");
    expect(state(true)).toBe("unreachable");
  });

  it("says so when the server can't be connected to", async () => {
    const state = await open(fails, fails);

    expect(state()).toBe("unreachable");
  });

  it("keeps loading until both requests have failed, so the tabs don't flash", async () => {
    const configFailedFirst = await open(fails, never);
    expect(configFailedFirst()).toBe("loading");
    expect(configFailedFirst(true)).toBe("unreachable");

    client.clear();

    const userFailedFirst = await open(never, fails);
    expect(userFailedFirst()).toBe("loading");
    expect(userFailedFirst(true)).toBe("unreachable");
  });

  it("keeps the tabs open when only /config fails and the dashboard asks for it again", async () => {
    for (const again of [never, fails]) {
      client.clear();
      let config: () => Promise<object> = fails;
      const state = await open(() => config(), answers({ id: 1 }));
      expect(state()).toBe("ready");

      config = again;
      watchConfig(() => config());
      expect(state()).toBe("ready");
      await settle();

      expect(state()).toBe("ready");
    }
  });

  it("opens the tabs when only /config never answers", async () => {
    const state = await open(never, answers({ id: 1 }));

    expect(state()).toBe("loading");
    expect(state(true)).toBe("ready");
  });

  it("opens the tabs for a cached user when /config was never cached and the server is down", async () => {
    for (const down of [never, fails]) {
      client.clear();
      client.setQueryData(["user"], { id: 1 });

      const state = await open(down, down);

      expect(state(true)).toBe("ready");
    }
  });

  it("opens the tabs when only the user fails to load", async () => {
    const state = await open(answers({}), fails);

    expect(state()).toBe("ready");
  });

  it("opens the tabs from the cache while the server is down", async () => {
    for (const down of [never, fails]) {
      client.clear();
      client.setQueryData(["config", "https://example.com"], {});
      client.setQueryData(["user"], { id: 1 });

      const state = await open(down, down);

      expect(state()).toBe("ready");
      expect(state(true)).toBe("ready");
    }
  });

  it("opens the tabs when the server answers after the message is up", async () => {
    let answer = (_: object) => {};
    const state = await open(
      () => new Promise((resolve) => (answer = resolve)),
      never
    );
    expect(state(true)).toBe("unreachable");

    answer({});
    await settle();

    expect(state(true)).toBe("ready");
  });

  it("asks again on retry, even when the last request is still hanging", async () => {
    for (const down of [never, fails]) {
      client.clear();
      let respond: () => Promise<object> = down;
      const state = await open(
        () => respond(),
        () => respond()
      );
      expect(state(true)).toBe("unreachable");

      respond = answers({ id: 1 });
      client.resetQueries({ queryKey: ["user"] });
      client.resetQueries({ queryKey: ["config"] });
      expect(state()).toBe("loading");
      await settle();

      expect(state()).toBe("ready");
    }
  });
});
