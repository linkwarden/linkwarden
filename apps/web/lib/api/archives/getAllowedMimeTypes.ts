import { ArchivedFormat } from "@linkwarden/types/global";
import { getImageFormat, getMimeTypes } from "@linkwarden/types/imageFormats";

export default function getAllowedMimeTypes(format: number): string[] {
  const imageFormat = getImageFormat(format);
  if (imageFormat) return getMimeTypes(imageFormat);

  switch (format) {
    case ArchivedFormat.pdf:
      return ["application/pdf"];
    case ArchivedFormat.monolith:
      return ["text/html"];
    default:
      return [];
  }
}
