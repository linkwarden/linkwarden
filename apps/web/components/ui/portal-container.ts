import { createContext, useContext } from "react";

// Popups like dropdown menus portal to <body> by default. Inside a vaul drawer
// that puts them outside the drawer, and vaul bundles its own copy of Radix
// Dialog, which doesn't see them as nested: its focus trap pulls focus back
// (closing the menu) and its `pointer-events: none` on <body> makes them
// untappable. Drawers provide their content element here so popups render
// inside it instead.
export const PortalContainerContext = createContext<HTMLElement | null>(null);

export const usePortalContainer = () =>
  useContext(PortalContainerContext) ?? undefined;
