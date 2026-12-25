import { useMemo } from "react";
import { useWindowDimensions, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSideInsets } from "@/lib/sideInsets";

const SHEET_RADIUS = 38;

// The containerStyle every action sheet shares. Full height sheets reach the
// status bar, and end above the keyboard while it's open.
export const useSheetStyle = ({ fullHeight = false } = {}) => {
  const sideInsets = useSideInsets();

  return useMemo<ViewStyle>(
    () => ({
      ...sideInsets,
      borderTopLeftRadius: SHEET_RADIUS,
      borderTopRightRadius: SHEET_RADIUS,
      borderCurve: "continuous",
      ...(fullHeight && { height: "100%" }),
    }),
    [sideInsets, fullHeight]
  );
};

// The space inside a full height sheet. Its routes can't shrink to fit, so ones
// with a list need this as their maxHeight.
export const useFullSheetHeight = () => {
  const { height } = useWindowDimensions();
  const { top, bottom } = useSafeAreaInsets();

  // The sheet itself keeps at least 20 points clear at the top
  return height - Math.max(top, 20) - bottom;
};
