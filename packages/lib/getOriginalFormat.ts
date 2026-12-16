import {
  ArchivedFormat,
  LinkIncludingShortenedCollectionAndTags,
} from "@linkwarden/types/global";

const getOriginalFormat = (
  link: LinkIncludingShortenedCollectionAndTags
): ArchivedFormat | null => {
  if (link.type === "pdf") return ArchivedFormat.pdf;
  else if (link.type === "image")
    return link.image?.endsWith("png")
      ? ArchivedFormat.png
      : ArchivedFormat.jpeg;
  else if (link.type === "monolith") return ArchivedFormat.monolith;
  else return null;
};

export default getOriginalFormat;
