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
import {
  BATCH_STORAGE_KEY,
  fingerprintCredential,
  interruptedBatchItem,
  type BatchState,
} from "../../@/lib/batchTransfer";
import { selectionAfterBatch, unsentTabIds } from "../../@/lib/batchSelection";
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

type PickerData = {
  tabs: CollectedTab[];
  groups: chrome.tabGroups.TabGroup[];
  selectedIds: number[];
  sourceWindowId: number;
  windowIds?: number[];
};

function Favicon({ url }: { url?: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!url || failedUrl === url || !/^(https?:|data:image\/)/i.test(url)) {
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

function DuplicateIcon() {
  return (
    <span
      className="duplicate-icon"
      title="This URL is open in multiple tabs"
      aria-label="This URL is open in multiple tabs"
    >
      <Copy size={13} aria-hidden="true" />
    </span>
  );
}

function TabTitle({ tab }: { tab: CollectedTab }) {
  const title = tab.title || tab.url || "Untitled tab";
  return (
    <span className="tab-heading">
      <Favicon url={tab.favIconUrl} />
      <span className="tab-title" title={title}>
        {title}
      </span>
      {tab.duplicate && <DuplicateIcon />}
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
              To check progress, right-click any tab and choose any Linkwarden
              tab menu action.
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
  const [selected, setSelected] = useState<Set<number>>(new Set());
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
          setBatch(result[BATCH_STORAGE_KEY] as BatchState | undefined);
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
      setError("The tab selection could not be found.");
      return;
    }
    const storage = getBrowser().storage.session;
    storage
      .get(key)
      .then((result) => {
        const snapshot = result[key] as PickerData | undefined;
        if (!snapshot) {
          setError("The tab selection has expired. Open the picker again.");
          return;
        }
        setData(snapshot);
        setSelected(new Set(snapshot.selectedIds));
        void storage.remove(key);
      })
      .catch(() => setError("The tab selection could not be loaded."));
  }, []);
  useEffect(() => {
    if (!data || !batch || batch.id === clearedBatchId) return;
    const next = selectionAfterBatch(batch, data.tabs, pickerId);
    if (next) {
      setSelected(next);
      setClearedBatchId(batch.id);
    }
  }, [data, batch, clearedBatchId, pickerId]);
  const toggle = (ids: number[], checked: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) checked ? next.add(id) : next.delete(id);
      return next;
    });
  if (error) return <main className="message">{error}</main>;
  if (!data) return <main className="message">Loading tabs…</main>;
  const windows = data.windowIds ?? [
    ...new Set(data.tabs.map((tab) => tab.windowId)),
  ];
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
    data.groups.some(
      (group) => inGroup(tab, group.windowId, group.id) && groupMatches(group)
    );
  const selectedTabs = data.tabs.filter((tab) => selected.has(tab.id));
  const row = (tab: CollectedTab) => (
    <label className="tab" key={tab.id}>
      <input
        type="checkbox"
        checked={selected.has(tab.id)}
        onChange={(event) => toggle([tab.id], event.target.checked)}
      />
      <span className="tab-text">
        <TabTitle tab={tab} />
        <span className="url" title={tab.url}>
          {tab.url || "URL unavailable"}
        </span>
      </span>
    </label>
  );
  if (batch?.status === "running") {
    const total = batch.items.length;
    const percentage = Math.round((batch.results.length / total) * 100);
    return (
      <div className="app processing-view">
        <header>
          <div className="brand-row">
            <Help />
            <p className="eyebrow">LINKWARDEN</p>
          </div>
          <h1>Sending tabs</h1>
          <p role="status">
            {batch.results.length} of {total} processed ({percentage}%)
          </p>
          <progress max={total} value={batch.results.length} />
          <p className="processing-note">
            Keep this window open to follow progress, or reopen it from the
            Linkwarden tab menu.
          </p>
        </header>
        <main className="processing-list">
          <section className="selected-summary" aria-label="Pending tabs">
            <h2>
              Pending tabs <span>{total - batch.results.length}</span>
            </h2>
            <div className="processing-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Tab</th>
                    <th>Group</th>
                    <th>Window</th>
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
                          {item.groupName ? (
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
                        <td>{item.windowLabel || "-"}</td>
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
    batch?.status === "failed" && unsentTabIds(batch, data.tabs);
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
              <h1>Choose tabs</h1>
            </div>
            <span className="count">{selected.size} selected</span>
          </div>
          <div className="search-field">
            <input
              ref={searchRef}
              className="search"
              type="search"
              aria-label="Search tabs, URLs or groups"
              placeholder="Search tabs, URLs or groups"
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
          <div className="actions">
            <div className="action-buttons">
              <button
                type="button"
                onClick={() =>
                  setSelected(
                    new Set(
                      data.tabs
                        .filter((tab) => !selected.has(tab.id))
                        .map((tab) => tab.id)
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
                  setSelected(new Set(data.tabs.map((tab) => tab.id)))
                }
                disabled={data.tabs.length === 0}
              >
                Select all tabs in all windows
              </button>
            </div>
          </div>
        </header>
        <main className="windows">
          <section className="selected-summary" aria-label="Tabs to send">
            <h2>
              Tabs to send <span>{selectedTabs.length}</span>
            </h2>
            {selectedTabs.length === 0 ? (
              <p>No tabs selected.</p>
            ) : (
              <div className="summary-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Tab</th>
                      <th>Group</th>
                      <th>Window</th>
                      <th>URL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedTabs.map((tab) => {
                      const group = data.groups.find(
                        (item) =>
                          item.id === tab.groupId &&
                          item.windowId === tab.windowId
                      );
                      return (
                        <tr key={tab.id}>
                          <td>
                            <label className="summary-tab">
                              <input
                                type="checkbox"
                                checked
                                onChange={() => toggle([tab.id], false)}
                              />
                              <TabTitle tab={tab} />
                            </label>
                          </td>
                          <td>
                            {group ? (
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
                          <td>Window {windows.indexOf(tab.windowId) + 1}</td>
                          <td className="summary-url" title={tab.url}>
                            {tab.url}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {windows.map((windowId, index) => {
            const windowTabs = data.tabs.filter((tab) =>
              inWindow(tab, windowId)
            );
            const groups = data.groups.filter(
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
                    {windowId === data.sourceWindowId && (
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
          {data.tabs.length === 0 && <p>No tabs available.</p>}
          {data.tabs.length > 0 && !data.tabs.some(visibleTab) && (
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
              Select unsent tabs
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
          {selected.size} of {data.tabs.length} tabs selected
        </span>
        <div className="action-buttons">
          <button type="button" onClick={() => window.close()}>
            Close
          </button>
          <button
            className="primary"
            type="button"
            disabled={
              selectedTabs.length === 0 || !batchChecked || batchPending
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
                items: selectedTabs.map((tab) => {
                  const group = data.groups.find(
                    (item) =>
                      item.id === tab.groupId && item.windowId === tab.windowId
                  );
                  return {
                    title: tab.title || "",
                    url: bookmarkableUrl(tab.url)!,
                    groupName: group
                      ? group.title || "Unnamed group"
                      : undefined,
                    groupColor: group?.color,
                    windowLabel: `Window ${windows.indexOf(tab.windowId) + 1}`,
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
