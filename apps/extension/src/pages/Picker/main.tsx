import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getBrowser } from "../../@/lib/utils";
import type { CollectedTab } from "../../@/lib/tabCollector";
import "./picker.css";

type PickerData = {
  tabs: CollectedTab[];
  groups: chrome.tabGroups.TabGroup[];
  selectedIds: number[];
  sourceWindowId: number;
};

export function Picker() {
  const [data, setData] = useState<PickerData>();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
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
            <p className="eyebrow">LINKWARDEN</p>
            <h1>Choose tabs</h1>
          </div>
          <span className="count">{selected.size} selected</span>
        </div>
        <input
          className="search"
          type="search"
          placeholder="Search titles or URLs"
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
          <button type="button" onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
        </div>
      </header>
      <main className="windows">
        {windows.map((windowId, index) => {
          const windowTabs = data.tabs.filter(
            (tab) => tab.windowId === windowId
          );
          const visible = windowTabs.filter(matches);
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
                const shown = members.filter(matches);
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
        {data.tabs.length > 0 && !data.tabs.some(matches) && (
          <p>No tabs match your search.</p>
        )}
      </main>
      <footer>
        <span>
          {selected.size} of {data.tabs.length} tabs selected
        </span>
        <button type="button" onClick={() => window.close()}>
          Close
        </button>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Picker />);
