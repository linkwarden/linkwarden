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
  it("registers tab menu actions without ellipses", () => {
    const installed = event();
    const create = vi.fn();
    const browser = {
      contextMenus: {
        onShown: event(),
        onHidden: event(),
        onClicked: event(),
        create,
        refresh: vi.fn(),
      },
      runtime: { onInstalled: installed },
    } as unknown as typeof chrome;
    registerTabMenu(browser);
    installed.fire();
    expect(create.mock.calls.map(([item]) => item.title)).toEqual([
      "Linkwarden",
      "Send tab",
      "Send selected tabs",
      "Send group",
      "Choose tabs",
    ]);
  });

  it("shows current-window selection and group information", async () => {
    const shown = event();
    const hidden = event();
    const clicked = event();
    const installed = event();
    const update = vi.fn().mockResolvedValue(undefined);
    const query = vi.fn().mockResolvedValue([
      { id: 1, url: "https://one.example" },
      { id: 2, url: "https://two.example" },
    ]);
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
    shown.fire(
      { contexts: ["tab"] },
      { id: 1, windowId: 9, groupId: 7, url: "https://one.example" }
    );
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

  it("hides send actions for internal pages and counts only eligible selections", async () => {
    const shown = event();
    const update = vi.fn().mockResolvedValue(undefined);
    const browser = {
      contextMenus: {
        onShown: shown,
        onHidden: event(),
        onClicked: event(),
        update,
        create: vi.fn(),
        refresh: vi.fn().mockResolvedValue(undefined),
      },
      runtime: { onInstalled: event() },
      tabs: {
        query: vi.fn().mockResolvedValue([
          { id: 1, url: "about:debugging" },
          { id: 2, url: "https://example.com" },
        ]),
      },
      tabGroups: { get: vi.fn().mockResolvedValue({ title: "Research" }) },
    } as unknown as typeof chrome;
    registerTabMenu(browser);
    shown.fire(
      { contexts: ["tab"] },
      { id: 1, windowId: 9, groupId: 7, url: "about:debugging" }
    );
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith("bulk-selected", {
        visible: false,
        title: "Send selected tabs (1)",
      })
    );
    expect(update).toHaveBeenCalledWith("bulk-tab", { visible: false });
    expect(update).toHaveBeenCalledWith("bulk-group", {
      visible: false,
      title: expect.stringContaining("Research"),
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
