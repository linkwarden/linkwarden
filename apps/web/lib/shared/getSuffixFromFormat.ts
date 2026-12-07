import { ArchivedFormat } from "@linkwarden/types/global";
import { getImageFormat } from "@linkwarden/types/imageFormats";

export default function getSuffixFromFormat(format: number): string | null {
  const imageFormat = getImageFormat(format);
  if (imageFormat) return `.${imageFormat.extension}`;

  switch (format) {
    case ArchivedFormat.pdf:
      return ".pdf";
    case ArchivedFormat.readability:
      return "_readability.json";
    case ArchivedFormat.monolith:
      return ".html";
    default:
      return null;
  }
}
