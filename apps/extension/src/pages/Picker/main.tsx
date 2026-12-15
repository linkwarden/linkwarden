import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CircleHelp, Copy, Globe, Monitor, Sun, Moon, X } from "lucide-react";
import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import {
  Form,
  FormField,
  FormItem,
  FormLabel,
} from "../../@/components/ui/Form";
import TagInput from "../../@/components/TagInput";
import CollectionInput from "../../@/components/CollectionInput";
import { getConfig } from "../../@/lib/config";
import type { configType } from "../../@/lib/validators/config";
import { getCollections } from "../../@/lib/actions/collections";
import { getShouldUseTagSearch, getTags } from "../../@/lib/actions/tags";
import "../Popup/index.css";
import { getBrowser } from "../../@/lib/utils";
import { bookmarkableUrl } from "../../@/lib/bookmarkableUrl";
import { collectionPath, planFolders } from "../../@/lib/folderPlan";
import {
  BATCH_STORAGE_KEY,
  fingerprintCredential,
  interruptedBatchItem,
  restoreBatch,
  type BatchState,
} from "../../@/lib/batchTransfer";
import { selectionAfterBatch, unsentLinkIds } from "../../@/lib/batchSelection";
import {
  usableFaviconUrl,
  type LinkId,
  type PickerLink,
} from "../../@/lib/linkSelection";
import type { PickerData } from "../../@/lib/pickerData";
import { trackPickerSize } from "../../@/lib/pickerSize";
import { BookmarkTree } from "./BookmarkTree";
import type { CollectedTab } from "../../@/lib/tabCollector";
import "./picker.css";

type Theme = "system" | "light" | "dark";

const themeLabels: Record<Theme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};
const nextTheme: Record<Theme, Theme> = {
  system: "light",
  light: "dark",
  dark: "system",
};

type Metadata = {
  collection: { id?: number; ownerId?: number; name: string };
  tags: { name: string; id?: number }[];
};

const queryClient = new QueryClient();
const preserveFolderHelp =
  'Recreate your bookmark folders as subcollections under the selected Linkwarden collection. Default browser containers (like "Bookmarks Toolbar") are omitted. Bookmarks not in folders go straight into the selected collection.';

function Favicon({ url }: { url?: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!url || failedUrl === url || !usableFaviconUrl(url)) {
    return <Globe className="tab-favicon" size={16} aria-hidden="true" />;
  }
  return (
    <img
      className="tab-favicon"
      src={url}
      width={16}
      height={16}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedUrl(url)}
    />
  );
}

function DuplicateIcon({ itemName }: { itemName: string }) {
  const label = `This URL is in multiple ${itemName}s`;
  return (
    <span className="duplicate-icon" title={label} aria-label={label}>
      <Copy size={13} aria-hidden="true" />
    </span>
  );
}

function LinkTitle({
  link,
  icon,
  itemName,
}: {
  link: PickerLink;
  icon?: string;
  itemName: string;
}) {
  const title = link.title || link.url || `Untitled ${itemName}`;
  return (
    <span className="tab-heading">
      <Favicon url={icon} />
      <span className="tab-title" title={title}>
        {title}
      </span>
      {link.duplicate && <DuplicateIcon itemName={itemName} />}
    </span>
  );
}

function Help() {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (open && dialog.current && !dialog.current.open)
      dialog.current.showModal();
  }, [open]);

  return (
    <>
      <button
        type="button"
        className="help-toggle"
        title="Help and tips"
        aria-label="Help and tips"
        onClick={() => setOpen(true)}
      >
        <CircleHelp size={17} aria-hidden="true" />
      </button>
      {open && (
        <dialog
          ref={dialog}
          className="help-dialog"
          aria-labelledby="help-title"
          onClose={() => setOpen(false)}
        >
          <div className="help-heading">
            <h2 id="help-title">Help and tips</h2>
            <button
              type="button"
              className="help-close"
              aria-label="Close help"
              title="Close"
              onClick={() => dialog.current?.close()}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <ul>
            <li>Closing this window does not stop a transfer.</li>
            <li>
              To check progress, reopen this window from a Linkwarden tab or
              bookmark menu action.
            </li>
            <li>
              Closing the browser ends the current transfer. Links already
              received remain in Linkwarden.
            </li>
          </ul>
        </dialog>
      )}
    </>
  );
}

export function Picker() {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem("linkwarden-picker-theme");
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  const [data, setData] = useState<PickerData>();
  const [selected, setSelected] = useState<Set<LinkId>>(new Set());
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [batch, setBatch] = useState<BatchState>();
  const [batchChecked, setBatchChecked] = useState(false);
  const [batchError, setBatchError] = useState("");
  const [batchPending, setBatchPending] = useState(false);
  const [clearedBatchId, setClearedBatchId] = useState<string>();
  const [pickerId] = useState(() => crypto.randomUUID());
  const [config, setConfig] = useState<configType>();
  const [collectionOpen, setCollectionOpen] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const [preserveFolders, setPreserveFolders] = useState(false);
  const form = useForm<Metadata>({
    defaultValues: { collection: { name: "Unorganized" }, tags: [] },
  });
  const { setValue } = form;
  const collection = form.watch("collection");
  const tags = form.watch("tags");
  const configured = !!config?.baseUrl && !!config?.apiKey;
  const collectionsQuery = useQuery({
    queryKey: ["collections", config?.baseUrl, config?.apiKey],
    queryFn: async () =>
      (
        await getCollections(config!.baseUrl, config!.apiKey)
      ).data.response.sort((a, b) => a.pathname.localeCompare(b.pathname)),
    enabled: configured,
  });
  const { data: canSearchTags = false } = useQuery({
    queryKey: ["tag-search-support", config?.baseUrl, config?.apiKey],
    queryFn: () => getShouldUseTagSearch(config!.baseUrl, config!.apiKey),
    enabled: configured,
  });
  const tagQuery = useInfiniteQuery({
    queryKey: [
      "tags",
      config?.baseUrl,
      config?.apiKey,
      canSearchTags ? tagSearch : "",
    ],
    queryFn: ({ pageParam }) =>
      getTags(
        config!.baseUrl,
        config!.apiKey,
        pageParam,
        canSearchTags ? tagSearch : ""
      ),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: configured,
  });
  useEffect(() => {
    let active = true;
    void getConfig()
      .then((value) => {
        if (!active) return;
        setConfig(value);
        setValue("collection", {
          name: value.defaultCollection || "Unorganized",
        });
      })
      .catch(() => setError("Could not load Linkwarden configuration."));
    return () => {
      active = false;
    };
  }, [setValue]);
  useEffect(() => trackPickerSize(getBrowser()), []);
  useEffect(() => {
    const preference = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      document.documentElement.dataset.theme =
        theme === "system" ? (preference.matches ? "dark" : "light") : theme;
      document.documentElement.classList.toggle(
        "dark",
        document.documentElement.dataset.theme === "dark"
      );
    };
    localStorage.setItem("linkwarden-picker-theme", theme);
    applyTheme();
    preference.addEventListener("change", applyTheme);
    return () => preference.removeEventListener("change", applyTheme);
  }, [theme]);
  useEffect(() => {
    const browser = getBrowser();
    let active = true;
    let updated = false;
    const onChanged = (
      changes: { [key: string]: chrome.storage.StorageChange },
      area: string
    ) => {
      if (area !== "session" || !(BATCH_STORAGE_KEY in changes)) return;
      updated = true;
      setBatch(changes[BATCH_STORAGE_KEY].newValue as BatchState | undefined);
    };
    browser.storage.onChanged.addListener(onChanged);
    void browser.runtime
      .sendMessage({ type: "batch-check" })
      .catch(() => undefined);
    void browser.storage.session
      .get(BATCH_STORAGE_KEY)
      .then((result) => {
        if (active && !updated)
          setBatch(
            restoreBatch(result[BATCH_STORAGE_KEY] as BatchState | undefined)
          );
      })
      .catch(() => {
        if (active) setBatchError("Could not read batch progress.");
      })
      .finally(() => {
        if (active) setBatchChecked(true);
      });
    return () => {
      active = false;
      browser.storage.onChanged.removeListener(onChanged);
    };
  }, []);
  useEffect(() => {
    const key = new URLSearchParams(location.search).get("key");
    if (!key) {
      setError("The selection could not be found.");
      return;
    }
    const storage = getBrowser().storage.session;
    storage
      .get(key)
      .then((result) => {
        const snapshot = result[key] as PickerData | undefined;
        if (!snapshot) {
          setError(
            "The selection has expired. Reopen this window and try again."
          );
          return;
        }
        if (snapshot.kind === "bookmarks")
          document.title = "Choose bookmarks \u00b7 Linkwarden";
        setData(snapshot);
        setSelected(new Set<LinkId>(snapshot.selectedIds));
        void storage.remove(key);
      })
      .catch(() => setError("The selection could not be loaded."));
  }, []);
  useEffect(() => {
    if (!data || !batch || batch.id === clearedBatchId) return;
    const links = data.kind === "bookmarks" ? data.bookmarks : data.tabs;
    const next = selectionAfterBatch<LinkId>(batch, links, pickerId);
    if (next) {
      setSelected(next);
      setClearedBatchId(batch.id);
    }
  }, [data, batch, clearedBatchId, pickerId]);
  const toggle = (ids: LinkId[], checked: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) checked ? next.add(id) : next.delete(id);
      return next;
    });
  if (error) return <main className="message">{error}</main>;
  if (!data) return <main className="message">Loading selection.</main>;
  const bookmarkData = data.kind === "bookmarks" ? data : undefined;
  const tabData = data.kind === "bookmarks" ? undefined : data;
  const entries = data.kind === "bookmarks" ? data.bookmarks : data.tabs;
  const itemName = bookmarkData ? "bookmark" : "tab";
  const itemPlural = `${itemName}s`;
  const summaryTitle = bookmarkData ? "Bookmarks to send" : "Tabs to send";
  const searchLabel = bookmarkData
    ? "Search bookmarks, URLs or folders"
    : "Search tabs, URLs or groups";
  const windows = tabData?.windowIds ?? [
    ...new Set(tabData?.tabs.map((tab) => tab.windowId)),
  ];
  const getGroup = (tab: CollectedTab) =>
    tabData?.groups.find(
      (group) => group.id === tab.groupId && group.windowId === tab.windowId
    );
  const windowLabel = (tab: CollectedTab) =>
    `Window ${windows.indexOf(tab.windowId) + 1}`;
  const iconFor = (link: (typeof entries)[number]) =>
    "folderPath" in link
      ? bookmarkData?.favicons[link.faviconIndex ?? -1]
      : link.favIconUrl;
  const inWindow = (tab: CollectedTab, windowId: number) =>
    tab.duplicateSources?.some((source) => source.windowId === windowId) ??
    tab.windowId === windowId;
  const inGroup = (tab: CollectedTab, windowId: number, groupId: number) =>
    tab.duplicateSources?.some(
      (source) => source.windowId === windowId && source.groupId === groupId
    ) ??
    (tab.windowId === windowId && tab.groupId === groupId);
  const search = filter.trim().toLowerCase();
  const matches = (tab: CollectedTab) =>
    !search ||
    `${tab.title ?? ""} ${tab.url ?? ""}`.toLowerCase().includes(search);
  const groupMatches = (group: chrome.tabGroups.TabGroup) =>
    !!search && (group.title || "Unnamed group").toLowerCase().includes(search);
  const visibleTab = (tab: CollectedTab) =>
    matches(tab) ||
    !!tabData?.groups.some(
      (group) => inGroup(tab, group.windowId, group.id) && groupMatches(group)
    );
  const selectedLinks = entries.filter((link) => selected.has(link.id));
  const preserveStructure = !!bookmarkData && preserveFolders;
  const destinationRoot =
    collectionsQuery.data?.find((item) => item.id === collection.id)
      ?.pathname ?? collection.name;
  let folderPlanError = "";
  if (preserveStructure) {
    try {
      planFolders(
        destinationRoot,
        selectedLinks.filter((link) => "folders" in link)
      );
    } catch (error) {
      folderPlanError =
        error instanceof Error
          ? error.message
          : "Could not plan bookmark destinations.";
    }
  }
  const row = (link: (typeof entries)[number]) => (
    <label className="tab" key={link.id}>
      <input
        type="checkbox"
        checked={selected.has(link.id)}
        onChange={(event) => toggle([link.id], event.target.checked)}
      />
      <span className="tab-text">
        <LinkTitle link={link} icon={iconFor(link)} itemName={itemName} />
        <span className="url" title={link.url}>
          {link.url || "URL unavailable"}
        </span>
      </span>
    </label>
  );
  if (batch?.status === "running") {
    const fromBookmarks = batch.source === "bookmarks";
    const pendingTitle = fromBookmarks ? "Pending bookmarks" : "Pending tabs";
    const preparation = batch.preparation;
    const foldersReady = preparation?.collectionIds.length ?? 0;
    const totalFolders = preparation?.steps.length ?? 0;
    const preparingFolders = foldersReady < totalFolders;
    const total = batch.items.length;
    const percentage = Math.round((batch.results.length / total) * 100);
    return (
      <div className="app processing-view">
        <header>
          <div className="brand-row">
            <Help />
            <p className="eyebrow">LINKWARDEN</p>
          </div>
          <h1>
            {preparingFolders
              ? "Preparing collections"
              : fromBookmarks
                ? "Sending bookmarks"
                : "Sending tabs"}
          </h1>
          {preparingFolders ? (
            <>
              <p role="status">
                {foldersReady} of {totalFolders} collections ready
              </p>
              <progress max={totalFolders} value={foldersReady} />
            </>
          ) : (
            <>
              <p role="status">
                {batch.results.length} of {total} processed ({percentage}%)
              </p>
              <progress max={total} value={batch.results.length} />
            </>
          )}
          <p className="processing-note">
            Keep this window open to follow progress, or reopen it from the
            Linkwarden tab or bookmark menu.
          </p>
        </header>
        <main className="processing-list">
          <section className="selected-summary" aria-label={pendingTitle}>
            <h2>
              {pendingTitle} <span>{total - batch.results.length}</span>
            </h2>
            <div
              className={
                fromBookmarks
                  ? "processing-table-scroll bookmark-columns"
                  : "processing-table-scroll"
              }
            >
              <table>
                <thead>
                  <tr>
                    <th>{fromBookmarks ? "Bookmark" : "Tab"}</th>
                    <th>
                      {fromBookmarks
                        ? batch.preserveFolderStructure
                          ? "Destination"
                          : "Folder"
                        : "Group"}
                    </th>
                    {!fromBookmarks && <th>Window</th>}
                    <th>URL</th>
                  </tr>
                </thead>
                <tbody>
                  {batch.items
                    .slice(batch.results.length)
                    .map((item, index) => (
                      <tr key={`${batch.results.length + index}-${item.url}`}>
                        <td>{item.title}</td>
                        <td>
                          {fromBookmarks ? (
                            item.folderPath || "-"
                          ) : item.groupName ? (
                            <span className="summary-group">
                              <span
                                className={`color color-${item.groupColor}`}
                              />
                              {item.groupName}
                            </span>
                          ) : (
                            "Ungrouped"
                          )}
                        </td>
                        {!fromBookmarks && <td>{item.windowLabel || "-"}</td>}
                        <td className="summary-url">{item.url}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>
        </main>
        <footer>
          <span>Collection: {batch.collection.name}</span>
          <button type="button" onClick={() => window.close()}>
            Close window
          </button>
        </footer>
      </div>
    );
  }
  const uncertainItem = batch && interruptedBatchItem(batch);
  const unsentIds =
    batch?.status === "failed" && unsentLinkIds<LinkId>(batch, entries);
  return (
    <div className="app">
      <fieldset
        className="picker-content"
        disabled={!batchChecked || batchPending}
      >
        <header>
          <div className="heading">
            <div>
              <div className="brand-row">
                <Help />
                <button
                  className="theme-toggle"
                  type="button"
                  title={`Theme: ${themeLabels[theme]}. Switch to ${
                    themeLabels[nextTheme[theme]]
                  }`}
                  aria-label={`Theme: ${themeLabels[theme]}. Switch to ${
                    themeLabels[nextTheme[theme]]
                  }`}
                  onClick={() => setTheme(nextTheme[theme])}
                >
                  {theme === "system" ? (
                    <Monitor size={16} />
                  ) : theme === "light" ? (
                    <Sun size={16} />
                  ) : (
                    <Moon size={16} />
                  )}
                </button>
                <p className="eyebrow">LINKWARDEN</p>
              </div>
              <h1>{bookmarkData ? "Choose bookmarks" : "Choose tabs"}</h1>
            </div>
            <span className="count">{selected.size} selected</span>
          </div>
          <div className="search-field">
            <input
              ref={searchRef}
              className="search"
              type="search"
              aria-label={searchLabel}
              placeholder={searchLabel}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            {filter && (
              <button
                type="button"
                className="clear-search"
                title="Clear search"
                aria-label="Clear search"
                onClick={() => {
                  setFilter("");
                  searchRef.current?.focus();
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>
          <Form {...form}>
            <div className="metadata-fields">
              <FormField
                control={form.control}
                name="collection"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Collection</FormLabel>
                    <CollectionInput
                      value={field.value}
                      onChange={field.onChange}
                      collections={collectionsQuery.data}
                      isLoading={configured && collectionsQuery.isLoading}
                      open={collectionOpen}
                      onOpenChange={setCollectionOpen}
                      fullScreen={false}
                    />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="tags"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Tags</FormLabel>
                    <TagInput
                      value={field.value}
                      onChange={field.onChange}
                      keepOpenOnSelect
                      placeholder="Select tags"
                      tags={
                        tagQuery.data?.pages.flatMap((page) => page.tags) ?? []
                      }
                      hasNextPage={tagQuery.hasNextPage}
                      isFetchingNextPage={tagQuery.isFetchingNextPage}
                      onSearchChange={setTagSearch}
                      onReachEnd={() => {
                        if (
                          tagQuery.hasNextPage &&
                          !tagQuery.isFetchingNextPage
                        )
                          void tagQuery.fetchNextPage();
                      }}
                    />
                  </FormItem>
                )}
              />
            </div>
          </Form>
          {config && !configured && (
            <p className="metadata-status">
              Configure your Linkwarden server in the extension settings to load
              collections and tags.
            </p>
          )}
          {(collectionsQuery.isError || tagQuery.isError) && (
            <p className="metadata-status" role="alert">
              Could not load collections or tags from Linkwarden. Check the
              extension settings and connection.
            </p>
          )}
          {folderPlanError && (
            <p className="metadata-status" role="alert">
              {folderPlanError}
            </p>
          )}
          <div className="actions">
            {bookmarkData && (
              <label className="preserve-folders" title={preserveFolderHelp}>
                <input
                  type="checkbox"
                  checked={preserveFolders}
                  onChange={(event) => setPreserveFolders(event.target.checked)}
                  aria-description={preserveFolderHelp}
                />
                Preserve folder structure
              </label>
            )}
            <div className="action-buttons">
              <button
                type="button"
                onClick={() =>
                  setSelected(
                    new Set(
                      entries
                        .filter((link) => !selected.has(link.id))
                        .map((link) => link.id)
                    )
                  )
                }
              >
                Reverse selection
              </button>
              <button type="button" onClick={() => setSelected(new Set())}>
                Clear selection
              </button>
              <button
                type="button"
                onClick={() =>
                  setSelected(new Set(entries.map((link) => link.id)))
                }
                disabled={entries.length === 0}
              >
                {bookmarkData
                  ? "Select all bookmarks"
                  : "Select all tabs in all windows"}
              </button>
            </div>
          </div>
        </header>
        <main className="windows">
          <section className="selected-summary" aria-label={summaryTitle}>
            <h2>
              {summaryTitle} <span>{selectedLinks.length}</span>
            </h2>
            {selectedLinks.length === 0 ? (
              <p>No {itemPlural} selected.</p>
            ) : (
              <div
                className={
                  bookmarkData
                    ? "summary-scroll bookmark-columns"
                    : "summary-scroll"
                }
              >
                <table>
                  <thead>
                    <tr>
                      <th>{bookmarkData ? "Bookmark" : "Tab"}</th>
                      <th>
                        {bookmarkData
                          ? preserveStructure
                            ? "Destination"
                            : "Folder"
                          : "Group"}
                      </th>
                      {!bookmarkData && <th>Window</th>}
                      <th>URL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedLinks.map((link) => {
                      const group =
                        "windowId" in link ? getGroup(link) : undefined;
                      const folder =
                        "folderPath" in link
                          ? preserveStructure
                            ? collectionPath(
                                destinationRoot,
                                link.folders ?? []
                              )
                            : link.folderPath
                          : undefined;
                      return (
                        <tr key={link.id}>
                          <td>
                            <label className="summary-tab">
                              <input
                                type="checkbox"
                                checked
                                onChange={() => toggle([link.id], false)}
                              />
                              <LinkTitle
                                link={link}
                                icon={iconFor(link)}
                                itemName={itemName}
                              />
                            </label>
                          </td>
                          <td>
                            {folder !== undefined ? (
                              <span title={folder}>{folder || "-"}</span>
                            ) : group ? (
                              <span className="summary-group">
                                <span
                                  className={`color color-${group.color}`}
                                />
                                <span
                                  className="summary-group-name"
                                  title={group.title || "Unnamed group"}
                                >
                                  {group.title || "Unnamed group"}
                                </span>
                              </span>
                            ) : (
                              "Ungrouped"
                            )}
                          </td>
                          {"windowId" in link && <td>{windowLabel(link)}</td>}
                          <td className="summary-url" title={link.url}>
                            {link.url}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {bookmarkData && (
            <BookmarkTree
              data={bookmarkData}
              search={search}
              selected={selected}
              toggle={toggle}
              renderLink={row}
            />
          )}
          {windows.map((windowId, index) => {
            if (!tabData) return null;
            const windowTabs = tabData.tabs.filter((tab) =>
              inWindow(tab, windowId)
            );
            const groups = tabData.groups.filter(
              (group) => group.windowId === windowId
            );
            const groupSections = groups.flatMap((group) => {
              const members = windowTabs.filter((tab) =>
                inGroup(tab, windowId, group.id)
              );
              const ownsRow = (tab: CollectedTab) =>
                tab.windowId === windowId && tab.groupId === group.id;
              const showGroup = !search || groupMatches(group);
              const shown = showGroup
                ? members
                : members.filter((tab) => ownsRow(tab) && visibleTab(tab));
              if (!shown.length) return [];
              const rows = shown.filter(ownsRow);
              return [
                {
                  group,
                  members,
                  rows,
                  hasDuplicates: rows.length < shown.length,
                },
              ];
            });
            const groupIds = new Set(groups.map((group) => group.id));
            const ungrouped = windowTabs.filter(
              (tab) =>
                tab.windowId === windowId &&
                !groupIds.has(tab.groupId) &&
                visibleTab(tab)
            );
            const duplicateUngrouped =
              !search &&
              windowTabs.some(
                (tab) =>
                  (tab.windowId !== windowId || tab.groupId !== -1) &&
                  tab.duplicateSources?.some(
                    (source) =>
                      source.windowId === windowId && source.groupId === -1
                  )
              );
            if (
              !groupSections.length &&
              !ungrouped.length &&
              !duplicateUngrouped
            )
              return null;
            return (
              <section className="window" key={windowId}>
                <div className="window-heading">
                  <label>
                    <input
                      type="checkbox"
                      checked={windowTabs.every((tab) => selected.has(tab.id))}
                      onChange={(event) =>
                        toggle(
                          windowTabs.map((tab) => tab.id),
                          event.target.checked
                        )
                      }
                    />{" "}
                    <strong>Window {index + 1}</strong>
                    {windowId === tabData.sourceWindowId && (
                      <span className="source">Current window</span>
                    )}
                  </label>
                  <span>{windowTabs.length} tabs</span>
                </div>
                {groupSections.map(
                  ({ group, members, rows, hasDuplicates }) => (
                    <div className="group" key={group.id}>
                      <label className="group-heading">
                        <input
                          type="checkbox"
                          checked={
                            members.length > 0 &&
                            members.every((tab) => selected.has(tab.id))
                          }
                          onChange={(event) =>
                            toggle(
                              members.map((tab) => tab.id),
                              event.target.checked
                            )
                          }
                        />
                        <span className={`color color-${group.color}`} />
                        <strong>{group.title || "Unnamed group"}</strong>
                        <span>{members.length} tabs</span>
                      </label>
                      {rows.map(row)}
                      {hasDuplicates && (
                        <p className="duplicate-note">
                          Some duplicate tabs are shown in another group or
                          window.
                        </p>
                      )}
                    </div>
                  )
                )}
                {(ungrouped.length > 0 || duplicateUngrouped) && (
                  <div className="group">
                    <div className="ungrouped">Ungrouped tabs</div>
                    {ungrouped.map(row)}
                    {duplicateUngrouped && (
                      <p className="duplicate-note">
                        Some duplicate tabs are shown in another group or
                        window.
                      </p>
                    )}
                  </div>
                )}
              </section>
            );
          })}
          {tabData?.tabs.length === 0 && <p>No tabs available.</p>}
          {!!tabData?.tabs.length && !tabData.tabs.some(visibleTab) && (
            <p>No tabs match your search.</p>
          )}
        </main>
      </fieldset>
      {batch && (
        <div className="result-notice" role="status">
          <div className="batch-results">
            <strong>
              {batch.status === "complete"
                ? "Transfer complete"
                : "Transfer stopped"}
            </strong>
            <p>
              {
                batch.results.filter((result) => result.status === "saved")
                  .length
              }{" "}
              saved,{" "}
              {
                batch.results.filter((result) => result.status === "skipped")
                  .length
              }{" "}
              skipped,{" "}
              {
                batch.results.filter((result) => result.status === "failed")
                  .length
              }{" "}
              failed.
            </p>
            {batch.error && <p>{batch.error}</p>}
            {uncertainItem && (
              <p className="summary-url">
                <strong>Outcome uncertain</strong>
                {uncertainItem.title && <>: {uncertainItem.title}</>}
                <br />
                {uncertainItem.url}
              </p>
            )}
            {batch.results.some((result) => result.status !== "saved") && (
              <details>
                <summary>Skipped and failed links</summary>
                <ul>
                  {batch.results.map((result, index) =>
                    result.status === "saved" ? null : (
                      <li key={index}>
                        <strong>{batch.items[index].title}</strong> -{" "}
                        {result.status}:{" "}
                        {result.message || "No detail available"}
                        <br />
                        {batch.items[index].url}
                      </li>
                    )
                  )}
                </ul>
              </details>
            )}
          </div>
          {unsentIds && unsentIds.size > 0 && (
            <button
              type="button"
              disabled={batchPending}
              onClick={() => setSelected(unsentIds)}
            >
              Select unsent {itemPlural}
            </button>
          )}
          <button
            type="button"
            disabled={batchPending}
            onClick={() => {
              setBatchPending(true);
              void getBrowser()
                .runtime.sendMessage({ type: "batch-clear" })
                .then((result) => {
                  if (!result?.ok)
                    setBatchError(
                      result?.error || "Could not clear transfer results."
                    );
                })
                .catch(() => setBatchError("Could not clear transfer results."))
                .finally(() => setBatchPending(false));
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {batchError && (
        <p className="metadata-status" role="alert">
          {batchError}
        </p>
      )}
      <footer>
        <span>
          {selected.size} of {entries.length} {itemPlural} selected
        </span>
        <div className="action-buttons">
          <button type="button" onClick={() => window.close()}>
            Close
          </button>
          <button
            className="primary"
            type="button"
            disabled={
              selectedLinks.length === 0 ||
              !batchChecked ||
              batchPending ||
              !!folderPlanError
            }
            onClick={() => {
              setFilter("");
              if (!configured) {
                setBatchError(
                  "Configure the Linkwarden server and API key in the extension settings first."
                );
                return;
              }
              setBatchPending(true);
              setBatchError("");
              const request = {
                pickerId,
                source: bookmarkData ? ("bookmarks" as const) : undefined,
                preserveFolderStructure: preserveStructure || undefined,
                items: selectedLinks.map((link) => {
                  const base = {
                    title: link.title || "",
                    url: bookmarkableUrl(link.url)!,
                  };
                  if ("folderPath" in link)
                    return {
                      ...base,
                      folderPath: preserveStructure
                        ? collectionPath(destinationRoot, link.folders)
                        : link.folderPath,
                      folders: preserveStructure ? link.folders : undefined,
                    };
                  const group = getGroup(link);
                  return {
                    ...base,
                    groupName: group
                      ? group.title || "Unnamed group"
                      : undefined,
                    groupColor: group?.color,
                    windowLabel: windowLabel(link),
                  };
                }),
                collection,
                tags,
                server: config?.baseUrl || "",
              };
              void fingerprintCredential(config!.apiKey)
                .then((credentialFingerprint) =>
                  getBrowser().runtime.sendMessage({
                    type: "batch-start",
                    request: { ...request, credentialFingerprint },
                  })
                )
                .then((result) => {
                  if (!result?.ok)
                    setBatchError(result?.error || "Could not start transfer.");
                })
                .catch(() => setBatchError("Could not start transfer."))
                .finally(() => setBatchPending(false));
            }}
          >
            Send to Linkwarden
          </button>
        </div>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <Picker />
  </QueryClientProvider>
);
