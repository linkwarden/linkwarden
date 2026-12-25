import React, { forwardRef } from "react";
import { TextInput, TextInputProps } from "react-native";
import { cn } from "@linkwarden/lib/utils";
import TextInputWithHideKeyboard from "./TextInputWithHideKeyboard";

type Props = TextInputProps & {
  // For sheets where the keyboard covers something Enter can't get back. Use it
  // on all of a sheet's fields, since a sheet doesn't move when it comes and goes
  hideKeyboardButton?: boolean;
};

const Input = forwardRef<TextInput, Props>(
  ({ className, hideKeyboardButton, ...props }, ref) => {
    const Field = hideKeyboardButton ? TextInputWithHideKeyboard : TextInput;

    return (
      <Field
        ref={ref}
        className={cn(
          "bg-base-200 text-base-content rounded-lg px-4 py-2",
          className
        )}
        {...props}
      />
    );
  }
);

export default Input;
