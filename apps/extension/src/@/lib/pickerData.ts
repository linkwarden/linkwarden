import type { FolderSegment } from "./folderPlan";
import type { PickerLink } from "./linkSelection";
import type { CollectedTab } from "./tabCollector";

export interface BookmarkLink extends PickerLink<string> {
  url: string;
  folderPath: string;
  folders: FolderSegment[];
  searchText: string;
  faviconIndex?: number;
}

export type BookmarkNode =
  | {
      kind: "folder";
      id: string;
      name: string;
      path: string;
      children: BookmarkNode[];
    }
  | { kind: "link"; id: string; representativeId: string };

export interface BookmarkPickerData {
  kind: "bookmarks";
  bookmarks: BookmarkLink[];
  tree: BookmarkNode[];
  favicons: string[];
  selectedIds: string[];
}

export interface TabPickerData {
  kind?: "tabs";
  tabs: CollectedTab[];
  groups: chrome.tabGroups.TabGroup[];
  selectedIds: number[];
  sourceWindowId: number;
  windowIds?: number[];
}

export type PickerData = TabPickerData | BookmarkPickerData;
