import { expect, it, vi } from "vitest";
import { getPickerSize, trackPickerSize } from "./pickerSize";

it("falls back to the default when no valid picker size can be read", async () => {
  const get = vi
    .fn()
    .mockResolvedValueOnce({
      "linkwarden-picker-size": { width: -1, height: 800 },
    })
    .mockRejectedValueOnce(new Error("Storage unavailable"));
  const browser = { storage: { local: { get } } } as unknown as typeof chrome;
  for (let i = 0; i < 2; i++)
    await expect(getPickerSize(browser)).resolves.toEqual({
      width: 960,
      height: 720,
    });
});

it("remembers the last normal popup size and ignores maximized bounds", async () => {
  const set = vi.fn().mockResolvedValue(undefined);
  const getCurrent = vi
    .fn()
    .mockResolvedValueOnce({
      type: "popup",
      state: "normal",
      width: 1100,
      height: 760,
    })
    .mockResolvedValueOnce({
      type: "popup",
      state: "normal",
      width: 1200,
      height: 800,
    })
    .mockResolvedValue({
      type: "popup",
      state: "maximized",
      width: 1920,
      height: 1080,
    });
  const browser = {
    windows: { getCurrent },
    storage: { local: { set } },
  } as unknown as typeof chrome;
  const view = Object.assign(new EventTarget(), {
    setTimeout: (callback: () => void, delay: number) =>
      setTimeout(callback, delay),
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  });
  const stop = trackPickerSize(
    browser,
    view as unknown as Window & typeof globalThis
  );
  try {
    view.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
    view.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    view.dispatchEvent(new Event("resize"));
    view.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(getCurrent).toHaveBeenCalledTimes(4));
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith({
      "linkwarden-picker-size": { width: 1200, height: 800 },
    });
  } finally {
    stop();
  }
});
