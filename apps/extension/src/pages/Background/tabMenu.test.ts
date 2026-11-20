import { describe, expect, it, vi } from "vitest";
import { registerTabMenu } from "./tabMenu";

function event() {
  let listener: (...args: never[]) => void = () => {};
  return {
    addListener: (fn: (...args: never[]) => void) => {
      listener = fn;
    },
    fire: (...args: unknown[]) => listener(...(args as never[])),
  };
}

describe("tab context menu", () => {
  it("shows current-window selection and group information", async () => {
    const shown = event();
    const hidden = event();
    const clicked = event();
    const installed = event();
    const update = vi.fn().mockResolvedValue(undefined);
    const query = vi.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]);
    const browser = {
      contextMenus: {
        onShown: shown,
        onHidden: hidden,
        onClicked: clicked,
        update,
        create: vi.fn(),
        refresh: vi.fn().mockResolvedValue(undefined),
      },
      runtime: { onInstalled: installed },
      tabs: { query },
      tabGroups: { get: vi.fn().mockResolvedValue({ title: "Research" }) },
    } as unknown as typeof chrome;
    registerTabMenu(browser);
    shown.fire({ contexts: ["tab"] }, { id: 1, windowId: 9, groupId: 7 });
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith("bulk-group", {
        visible: true,
        title: expect.stringContaining("Research"),
      })
    );
    expect(query).toHaveBeenCalledWith({ windowId: 9, highlighted: true });
    expect(update).toHaveBeenCalledWith("bulk-selected", {
      visible: true,
      title: "Send selected tabs (2)",
    });
  });

  it("does not register Firefox-specific menus when the API is unavailable", () => {
    const onInstalled = event();
    registerTabMenu({
      contextMenus: {},
      runtime: { onInstalled },
    } as unknown as typeof chrome);
    expect(() => onInstalled.fire()).not.toThrow();
  });
});
