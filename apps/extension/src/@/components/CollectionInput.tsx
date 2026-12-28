import { KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { CaretSortIcon } from "@radix-ui/react-icons";
import { ChevronRight, Search, X } from "lucide-react";
import { Button } from "./ui/Button.tsx";
import { FormControl } from "./ui/Form.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/Popover.tsx";
import { Collection } from "../lib/actions/collections.ts";
import { useListboxKeys } from "../../hooks/useListboxKeys.ts";
import {
  ancestorIds,
  buildTree,
  matchesSearch,
  visibleRows,
} from "../lib/collectionTree.ts";

// Indent per tree level, in rem.
const INDENT = 1.25;

type Props = {
  value?: { id?: number; ownerId?: number; name: string };
  onChange: (collection: {
    id?: number;
    ownerId?: number;
    name: string;
  }) => void;
  collections: Collection[] | undefined;
  isLoading: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fullScreen: boolean;
};

export default function CollectionInput({
  value,
  onChange,
  collections,
  isLoading,
  open,
  onOpenChange,
  fullScreen,
}: Props) {
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const searching = search.trim() !== "";

  const tree = useMemo(() => buildTree(collections ?? []), [collections]);

  // The chosen collection's branch opens on its own, so the list shows where
  // it sits.
  useEffect(() => {
    if (value?.id === undefined) return;

    const ids = ancestorIds(tree, value.id);
    setExpanded((open) =>
      ids.every((id) => open.has(id)) ? open : new Set([...open, ...ids])
    );
  }, [tree, value?.id]);

  const rows = useMemo(
    () => visibleRows(tree, expanded, search),
    [tree, expanded, search]
  );

  // While searching, a branch shows as open only when a match is under it.
  const searchParents = useMemo(
    () => (searching ? new Set(rows.map((row) => row.treeParentId)) : null),
    [searching, rows]
  );

  const toggle = (id: number) =>
    setExpanded((open) => {
      const next = new Set(open);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const isChosen = (collection: Collection) =>
    value?.id !== undefined
      ? collection.id === value.id
      : collection.name === value?.name;

  const handleSelect = (collection: Collection) => {
    onChange({
      id: collection.id,
      ownerId: collection.ownerId,
      name: collection.name,
    });

    onOpenChange(false);
  };

  const { activeIndex, listId, optionId, handleKeyDown } = useListboxKeys({
    options: rows,
    onEnter: (collection) => collection && handleSelect(collection),
    onClose: () => onOpenChange(false),
    resetKey: search,
  });

  // Right opens the highlighted collection's branch and left closes it. While
  // searching they move the cursor in the search text instead.
  const handleTreeKeyDown = (e: KeyboardEvent) => {
    const row = activeIndex === null ? undefined : rows[activeIndex];

    if (
      !searching &&
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      row?.hasChildren
    ) {
      if (expanded.has(row.id) !== (e.key === "ArrowRight")) toggle(row.id);
      e.preventDefault();
      return;
    }

    handleKeyDown(e);
  };

  // Brings the chosen collection into view when the list opens.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;

    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open]);

  const list = (
    <div
      onKeyDown={handleTreeKeyDown}
      className={`flex h-full w-full flex-col bg-popover text-popover-foreground ${
        fullScreen ? "rounded-none" : "rounded-md"
      }`}
    >
      <div className="flex items-center border-b px-3">
        <Search aria-hidden className="mr-2 h-4 w-4 shrink-0 opacity-50" />
        <input
          autoFocus={fullScreen}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            activeIndex === null ? undefined : optionId(activeIndex)
          }
          className="flex h-11 w-full min-w-[280px] bg-transparent py-3 text-sm outline-none placeholder:text-muted-foreground"
          placeholder="Search Collection..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {isLoading ? (
        <p className="w-full text-center my-auto">Loading...</p>
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-sm">No Collection found.</p>
      ) : (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          className="w-full overflow-y-auto p-1 text-foreground"
        >
          {rows.map((collection, index) => {
            const branchOpen = searchParents
              ? searchParents.has(collection.id)
              : expanded.has(collection.id);

            return (
              <div
                key={collection.id}
                id={optionId(index)}
                role="option"
                aria-selected={isChosen(collection)}
                title={collection.pathname}
                onClick={() => handleSelect(collection)}
                style={{ paddingLeft: `${collection.depth * INDENT}rem` }}
                className={`relative flex cursor-pointer select-none items-center gap-1 rounded-sm py-1.5 pr-2 text-sm hover:bg-accent hover:text-accent-foreground ${
                  index === activeIndex
                    ? "bg-accent text-accent-foreground"
                    : ""
                } ${isChosen(collection) ? "font-semibold" : ""}`}
              >
                {collection.hasChildren ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    disabled={searching}
                    aria-expanded={branchOpen}
                    aria-label={
                      branchOpen ? "Hide subcollections" : "Show subcollections"
                    }
                    onClick={(e) => {
                      // Opening a branch isn't choosing the collection.
                      e.stopPropagation();
                      toggle(collection.id);
                    }}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded opacity-60 hover:opacity-100"
                  >
                    <ChevronRight
                      aria-hidden
                      className={`h-4 w-4 transition-transform ${
                        branchOpen ? "rotate-90" : ""
                      }`}
                    />
                  </button>
                ) : (
                  <span className="w-6 shrink-0" />
                )}
                <span
                  className={`truncate ${
                    // Parents shown only to place a match.
                    searching && !matchesSearch(collection.name, search)
                      ? "text-neutral-500"
                      : ""
                  }`}
                >
                  {collection.name}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <div className="min-w-full">
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <FormControl>
            <Button
              variant="outline"
              aria-haspopup={fullScreen ? "dialog" : "listbox"}
              aria-expanded={open}
              className="w-full justify-between bg-neutral-100 dark:bg-neutral-900"
            >
              {isLoading
                ? "Unorganized"
                : value?.name || "Select a collection..."}
              <CaretSortIcon
                aria-hidden
                className="ml-2 h-4 w-4 shrink-0 opacity-50"
              />
            </Button>
          </FormControl>
        </PopoverTrigger>

        {open &&
          (fullScreen ? (
            <div
              role="dialog"
              aria-modal
              aria-label="Select a collection"
              className="fade-up fixed inset-0 z-50 h-full w-full bg-white"
            >
              <Button
                type="button"
                aria-label="Close"
                className="absolute top-1 right-1 bg-transparent hover:bg-transparent hover:opacity-50 transition-colors ease-in-out duration-200"
                onClick={() => onOpenChange(false)}
              >
                <X aria-hidden className="h-4 w-4 text-black dark:text-white" />
              </Button>
              {list}
            </div>
          ) : (
            <PopoverContent className="min-w-full p-0 h-[250px]">
              {list}
            </PopoverContent>
          ))}
      </Popover>
    </div>
  );
}
