import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CircleHelp, Monitor, Sun, Moon, X } from "lucide-react";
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
  DEFAULT_SIMULATION_DELAY_SECONDS,
  SIMULATION_STORAGE_KEY,
} from "../../@/lib/batchSimulation";
import type { SimulationState } from "../../@/lib/batchSimulation";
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
};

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
            <li>Closing the picker does not stop a running simulation.</li>
            <li>
              To check progress, right-click any tab and choose any Linkwarden
              tab menu action.
            </li>
            <li>Closing the browser ends the current simulation session.</li>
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
  const [showPreview, setShowPreview] = useState(false);
  const [simulation, setSimulation] = useState<SimulationState>();
  const [simulationChecked, setSimulationChecked] = useState(false);
  const [delay, setDelay] = useState(DEFAULT_SIMULATION_DELAY_SECONDS);
  const [simulationError, setSimulationError] = useState("");
  const [simulationPending, setSimulationPending] = useState(false);
  const [clearedBatchId, setClearedBatchId] = useState<string>();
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
      if (area !== "session" || !(SIMULATION_STORAGE_KEY in changes)) return;
      updated = true;
      setSimulation(
        changes[SIMULATION_STORAGE_KEY].newValue as SimulationState | undefined
      );
    };
    browser.storage.onChanged.addListener(onChanged);
    void browser.storage.session
      .get(SIMULATION_STORAGE_KEY)
      .then((result) => {
        if (active && !updated)
          setSimulation(
            result[SIMULATION_STORAGE_KEY] as SimulationState | undefined
          );
      })
      .catch(() => {
        if (active) setSimulationError("Could not read simulation progress.");
      })
      .finally(() => {
        if (active) setSimulationChecked(true);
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
    if (
      data &&
      simulation?.status === "complete" &&
      simulation.id !== clearedBatchId
    ) {
      setSelected(new Set());
      setClearedBatchId(simulation.id);
    }
  }, [data, simulation, clearedBatchId]);
  const toggle = (ids: number[], checked: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) checked ? next.add(id) : next.delete(id);
      return next;
    });
  if (error) return <main className="message">{error}</main>;
  if (!data) return <main className="message">Loading tabs…</main>;
  const windows = [...new Set(data.tabs.map((tab) => tab.windowId))];
  const search = filter.trim().toLowerCase();
  const matches = (tab: CollectedTab) =>
    !search ||
    `${tab.title ?? ""} ${tab.url ?? ""}`.toLowerCase().includes(search);
  const groupMatches = (group: chrome.tabGroups.TabGroup) =>
    !!search && (group.title || "Unnamed group").toLowerCase().includes(search);
  const visibleTab = (tab: CollectedTab) =>
    matches(tab) ||
    data.groups.some(
      (group) => group.id === tab.groupId && groupMatches(group)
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
        <span className="tab-title">
          {tab.title || tab.url || "Untitled tab"}
        </span>
        <span className="url">{tab.url || "URL unavailable"}</span>
      </span>
    </label>
  );
  if (simulation?.status === "running") {
    const total = simulation.items.length;
    const percentage = Math.round((simulation.processed / total) * 100);
    return (
      <div className="app processing-view">
        <header>
          <div className="brand-row">
            <Help />
            <p className="eyebrow">LINKWARDEN</p>
          </div>
          <h1>Simulated transfer</h1>
          <p role="status">
            {simulation.processed} of {total} processed ({percentage}%)
          </p>
          <progress max={total} value={simulation.processed} />
          <p className="processing-note">
            Simulation only - no links have been sent.
          </p>
        </header>
        <main className="processing-list">
          <section className="selected-summary" aria-label="Pending tabs">
            <h2>
              Pending tabs <span>{total - simulation.processed}</span>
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
                  {simulation.items
                    .slice(simulation.processed)
                    .map((item, index) => (
                      <tr key={`${simulation.processed + index}-${item.url}`}>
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
          <span>Collection: {simulation.collection.name}</span>
          <button type="button" onClick={() => window.close()}>
            Close window
          </button>
        </footer>
      </div>
    );
  }
  return (
    <div className="app">
      <fieldset
        className="picker-content"
        disabled={!simulationChecked || simulationPending}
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
          <input
            className="search"
            type="search"
            placeholder="Search tabs, URLs or groups"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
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
                              <span>
                                {tab.title || tab.url || "Untitled tab"}
                              </span>
                            </label>
                          </td>
                          <td>
                            {group ? (
                              <span className="summary-group">
                                <span
                                  className={`color color-${group.color}`}
                                />
                                {group.title || "Unnamed group"}
                              </span>
                            ) : (
                              "Ungrouped"
                            )}
                          </td>
                          <td>Window {windows.indexOf(tab.windowId) + 1}</td>
                          <td className="summary-url">{tab.url}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {windows.map((windowId, index) => {
            const windowTabs = data.tabs.filter(
              (tab) => tab.windowId === windowId
            );
            const visible = windowTabs.filter(visibleTab);
            if (!visible.length) return null;
            const groups = data.groups.filter(
              (group) => group.windowId === windowId
            );
            const groupIds = new Set(groups.map((group) => group.id));
            const ungrouped = visible.filter(
              (tab) => !groupIds.has(tab.groupId)
            );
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
                {groups.map((group) => {
                  const members = windowTabs.filter(
                    (tab) => tab.groupId === group.id
                  );
                  const shown = members.filter(visibleTab);
                  if (!shown.length) return null;
                  return (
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
                      {shown.map(row)}
                    </div>
                  );
                })}
                {ungrouped.length > 0 && (
                  <div className="group">
                    <div className="ungrouped">Ungrouped tabs</div>
                    {ungrouped.map(row)}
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
      {simulation && (
        <div className="result-notice" role="status">
          <span>
            {simulation.status === "complete"
              ? `Simulation complete: ${simulation.processed} of ${simulation.items.length} items processed.`
              : `Simulation stopped after ${simulation.processed} of ${
                  simulation.items.length
                } items. ${simulation.error || ""}`}{" "}
            No links were sent.
          </span>
          <button
            type="button"
            disabled={simulationPending}
            onClick={() => {
              setSimulationPending(true);
              void getBrowser()
                .runtime.sendMessage({ type: "simulation-clear" })
                .then((result) => {
                  if (!result?.ok)
                    setSimulationError(
                      result?.error || "Could not clear simulation."
                    );
                })
                .catch(() => setSimulationError("Could not clear simulation."))
                .finally(() => setSimulationPending(false));
            }}
          >
            Dismiss
          </button>
          {simulationError && <span role="alert">{simulationError}</span>}
        </div>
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
              selectedTabs.length === 0 ||
              !simulationChecked ||
              simulationPending
            }
            onClick={() => setShowPreview(true)}
          >
            Send to Linkwarden
          </button>
        </div>
      </footer>
      {showPreview && (
        <div className="overlay">
          <section
            className="preview"
            role="dialog"
            aria-modal="true"
            aria-labelledby="preview-title"
          >
            <h2 id="preview-title">Final selection</h2>
            <p>Debug preview - nothing has been sent.</p>
            <p>
              <strong>Server:</strong> {config?.baseUrl || "Not configured"}
            </p>
            <p>
              <strong>Collection:</strong> {collection?.name || "Unorganized"}
              {collection?.id !== undefined && ` (ID ${collection.id})`}
            </p>
            <p>
              <strong>Tags:</strong>{" "}
              {tags.length ? tags.map((tag) => tag.name).join(", ") : "None"}
            </p>
            <div className="preview-list">
              {selectedTabs.map((tab) => (
                <div className="preview-row" key={tab.id}>
                  <strong>{tab.title || "Untitled tab"}</strong>
                  <span>{bookmarkableUrl(tab.url)}</span>
                </div>
              ))}
            </div>
            <label className="delay-control">
              Delay between items (seconds)
              <input
                type="number"
                min="0.1"
                step="0.1"
                value={delay}
                onChange={(event) => setDelay(event.target.valueAsNumber)}
              />
            </label>
            {simulationError && <p role="alert">{simulationError}</p>}
            <div className="action-buttons preview-actions">
              <button type="button" onClick={() => setShowPreview(false)}>
                Back to selection
              </button>
              <button
                className="primary"
                type="button"
                disabled={
                  simulationPending || !Number.isFinite(delay) || delay <= 0
                }
                onClick={() => {
                  setSimulationPending(true);
                  setSimulationError("");
                  const request = {
                    items: selectedTabs.map((tab) => {
                      const group = data.groups.find(
                        (item) =>
                          item.id === tab.groupId &&
                          item.windowId === tab.windowId
                      );
                      return {
                        title: tab.title || "Untitled tab",
                        url: bookmarkableUrl(tab.url)!,
                        groupName: group
                          ? group.title || "Unnamed group"
                          : undefined,
                        groupColor: group?.color,
                        windowLabel: `Window ${
                          windows.indexOf(tab.windowId) + 1
                        }`,
                      };
                    }),
                    collection,
                    tags,
                    server: config?.baseUrl || "",
                    delaySeconds: delay,
                  };
                  void getBrowser()
                    .runtime.sendMessage({ type: "simulation-start", request })
                    .then((result) => {
                      if (!result?.ok) {
                        setSimulationError(
                          result?.error || "Could not start simulation."
                        );
                        return;
                      }
                      setShowPreview(false);
                    })
                    .catch(() =>
                      setSimulationError("Could not start simulation.")
                    )
                    .finally(() => setSimulationPending(false));
                }}
              >
                Start simulated transfer
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <Picker />
  </QueryClientProvider>
);
