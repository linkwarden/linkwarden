import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { X } from "lucide-react-native";
import { useColorScheme } from "nativewind";
import { cn } from "@linkwarden/lib/utils";
import { rawTheme, ThemeName } from "@/lib/colors";
import GlassButton from "@/components/ui/GlassButton";

type SheetHeaderProps = {
  title: string;
  onClose: () => void;
  leftSlot?: ReactNode;
  align?: "center" | "left";
  className?: string;
  titleClassName?: string;
};

export default function SheetHeader({
  title,
  onClose,
  leftSlot,
  align = "center",
  className,
  titleClassName,
}: SheetHeaderProps) {
  const { colorScheme } = useColorScheme();
  const theme = rawTheme[colorScheme as ThemeName];

  return (
    <View
      className={cn("relative min-h-[84px] justify-center px-8", className)}
    >
      {leftSlot ? (
        <View className="absolute left-5 top-0 bottom-0 justify-center z-10">
          {leftSlot}
        </View>
      ) : null}

      <Text
        className={cn(
          "font-semibold text-lg text-base-content",
          align === "center"
            ? "text-center px-12"
            : leftSlot
              ? "text-left pl-12 pr-12"
              : "text-left pr-12",
          titleClassName
        )}
      >
        {title}
      </Text>

      <View className="absolute right-5 top-0 bottom-0 justify-center z-10">
        <GlassButton
          label={`Close ${title}`}
          size={44}
          fallbackColor={theme["base-100"]}
          onPress={onClose}
        >
          <X size={22} color={theme["base-content"]} />
        </GlassButton>
      </View>
    </View>
  );
}
