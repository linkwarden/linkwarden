import { useTranslation } from "next-i18next";
import { Direction, getLocaleDirection } from "@/lib/client/direction";

export default function useDirection(): Direction {
  const { i18n } = useTranslation();
  return getLocaleDirection(i18n?.language);
}
