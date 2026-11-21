import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Monitor, Sun, Moon } from "lucide-react";
import { getBrowser } from "../../@/lib/utils";
import { bookmarkableUrl } from "../../@/lib/bookmarkableUrl";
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

type PickerData = {
  tabs: CollectedTab[];
  groups: chrome.tabGroups.TabGroup[];
  selectedIds: number[];
  sourceWindowId: number;
};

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
  useEffect(() => {
    const preference = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      document.documentElement.dataset.theme =
        theme === "system" ? (preference.matches ? "dark" : "light") : theme;
    };
    localStorage.setItem("linkwarden-picker-theme", theme);
    applyTheme();
    preference.addEventListener("change", applyTheme);
    return () => preference.removeEventListener("change", applyTheme);
  }, [theme]);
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
  const selectAll =
    data.tabs.length > 0 && data.tabs.every((tab) => selected.has(tab.id));
  return (
    <div className="app">
      <header>
        <div className="heading">
          <div>
            <div className="brand-row">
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
        <div className="actions">
          <label>
            <input
              type="checkbox"
              checked={selectAll}
              onChange={(event) =>
                toggle(
                  data.tabs.map((tab) => tab.id),
                  event.target.checked
                )
              }
            />{" "}
            Select all tabs in all windows
          </label>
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
                              <span className={`color color-${group.color}`} />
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
          const ungrouped = visible.filter((tab) => !groupIds.has(tab.groupId));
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
            disabled={selectedTabs.length === 0}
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
            <div className="preview-list">
              {selectedTabs.map((tab) => (
                <div className="preview-row" key={tab.id}>
                  <strong>{tab.title || "Untitled tab"}</strong>
                  <span>{bookmarkableUrl(tab.url)}</span>
                </div>
              ))}
            </div>
            <button type="button" onClick={() => setShowPreview(false)}>
              Back to selection
            </button>
          </section>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Picker />);
