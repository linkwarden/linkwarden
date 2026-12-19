import { expect, it, vi } from "vitest";
import { registerBookmarkMenu } from "./bookmarkMenu";

it("reads the bookmark tree only on click and opens the shared picker without a tab argument", async () => {
  let onInstalled!: () => void;
  let onClicked!: (info: { menuItemId: string; bookmarkId?: string }) => void;
  const createMenu = vi.fn();
  const getTree = vi.fn(async () => [
    {
      id: "root",
      children: [
        { id: "clicked", title: "Clicked", url: "https://one.test/" },
        { id: "other", title: "Other", url: "https://two.test/" },
      ],
    },
  ]);
  const openWindow = vi.fn();
  const save = vi.fn();
  const browser = {
    contextMenus: {
      create: createMenu,
      onShown: {},
      onClicked: {
        addListener: (listener: typeof onClicked) => {
          onClicked = listener;
        },
      },
    },
    runtime: {
      onInstalled: {
        addListener: (listener: typeof onInstalled) => {
          onInstalled = listener;
        },
      },
      getURL: (path: string) => path,
    },
    bookmarks: { getTree },
    windows: { getAll: vi.fn().mockResolvedValue([]), create: openWindow },
    storage: {
      session: { set: save },
      local: {
        get: vi
          .fn()
          .mockResolvedValue({
            "linkwarden-picker-size": { width: 1200, height: 800 },
          }),
      },
    },
  } as unknown as typeof chrome;
  registerBookmarkMenu(browser);
  onInstalled();
  expect(createMenu).toHaveBeenCalledWith({
    id: "bulk-bookmarks",
    title: "Send to Linkwarden",
    contexts: ["bookmark"],
  });
  expect(getTree).not.toHaveBeenCalled();
  onClicked({ menuItemId: "bulk-bookmarks", bookmarkId: "clicked" });
  await vi.waitFor(() => expect(openWindow).toHaveBeenCalledOnce());
  expect(getTree).toHaveBeenCalledOnce();
  const [snapshot] = Object.values(save.mock.calls[0][0]);
  expect(snapshot).toMatchObject({
    kind: "bookmarks",
    selectedIds: ["clicked"],
    bookmarks: [{ id: "clicked" }, { id: "other" }],
  });
  expect(openWindow).toHaveBeenCalledWith(
    expect.objectContaining({
      width: 1200,
      height: 800,
      url: expect.stringMatching(/^src\/pages\/Picker\/picker\.html\?key=/),
    })
  );
});
