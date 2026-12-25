import type { ReactNode } from "react";
import { TouchableOpacity } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { useColorScheme } from "nativewind";

type Props = {
  label: string;
  size: number;
  // Shown where there's no Liquid Glass: Android and iOS before 26
  fallbackColor: string;
  onPress: () => void;
  children: ReactNode;
};

export default function GlassButton({
  label,
  size,
  fallbackColor,
  onPress,
  children,
}: Props) {
  const { colorScheme } = useColorScheme();
  const hasGlass = isLiquidGlassAvailable();

  return (
    <TouchableOpacity
      activeOpacity={hasGlass ? 1 : 0.5}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
    >
      <GlassView
        isInteractive
        colorScheme={colorScheme}
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: hasGlass ? undefined : fallbackColor,
        }}
      >
        {children}
      </GlassView>
    </TouchableOpacity>
  );
}
