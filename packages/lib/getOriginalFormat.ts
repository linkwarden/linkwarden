import {
  ArchivedFormat,
  LinkIncludingShortenedCollectionAndTags,
} from "@linkwarden/types/global";
import { getImageFormatFromPath } from "@linkwarden/types/imageFormats";

const getOriginalFormat = (
  link: LinkIncludingShortenedCollectionAndTags
): ArchivedFormat | null => {
  if (link.type === "pdf") return ArchivedFormat.pdf;
  else if (link.type === "image")
    return getImageFormatFromPath(link.image)?.format ?? null;
  else return null;
};

export default getOriginalFormat;
