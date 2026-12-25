import { forwardRef, useId, useImperativeHandle, useRef } from "react";
import {
  InputAccessoryView,
  Keyboard,
  Platform,
  Pressable,
  TextInput,
  TextInputProps,
} from "react-native";
import { SymbolView } from "expo-symbols";
import { useColorScheme } from "nativewind";
import { rawTheme, ThemeName } from "@/lib/colors";
import GlassButton from "./GlassButton";

function HideKeyboardButton({
  inputID,
  onReady,
}: {
  inputID: string;
  onReady: () => void;
}) {
  const { colorScheme } = useColorScheme();
  const theme = rawTheme[colorScheme as ThemeName];

  return (
    <InputAccessoryView nativeID={inputID}>
      {/* This row takes every tap over its full width, not just the button's */}
      <Pressable
        accessible={false}
        className="shrink items-end px-4 pb-2"
        onPress={Keyboard.dismiss}
        onLayout={(event) => {
          if (event.nativeEvent.layout.height > 0) onReady();
        }}
      >
        <GlassButton
          label="Hide keyboard"
          size={48}
          fallbackColor={theme["neutral-content"]}
          onPress={Keyboard.dismiss}
        >
          <SymbolView
            name="keyboard.chevron.compact.down"
            tintColor={theme["base-content"]}
            size={24}
          />
        </GlassButton>
      </Pressable>
    </InputAccessoryView>
  );
}

const IPhoneTextInput = forwardRef<TextInput, TextInputProps>(
  ({ autoFocus, ...props }, ref) => {
    const inputID = useId();
    const inputRef = useRef<TextInput>(null);

    useImperativeHandle(ref, () => inputRef.current as TextInput);

    // The native autoFocus opens the keyboard before the button is laid out, so
    // the button is missing or sheets leave no room for it
    const shouldFocus = useRef(autoFocus);
    const focusOnce = () => {
      if (!shouldFocus.current) return;
      shouldFocus.current = false;
      inputRef.current?.focus();
    };

    return (
      <>
        <TextInput {...props} ref={inputRef} inputAccessoryViewID={inputID} />
        <HideKeyboardButton inputID={inputID} onReady={focusOnce} />
      </>
    );
  }
);

// Android and iPad keyboards already come with a key that hides them
export default Platform.OS === "ios" && !Platform.isPad
  ? IPhoneTextInput
  : TextInput;
