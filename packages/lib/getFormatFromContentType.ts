import { ArchivedFormat } from "@linkwarden/types/global";
import { getImageFormatFromMimeType } from "@linkwarden/types/imageFormats";

const getFormatFromContentType = (contentType: string): ArchivedFormat => {
  const imageFormat = getImageFormatFromMimeType(contentType);
  if (imageFormat) return imageFormat.format;

  switch (contentType) {
    case "application/pdf":
      return ArchivedFormat.pdf;
    case "text/html":
      return ArchivedFormat.monolith;
    case "text/plain":
      return ArchivedFormat.readability;
    default:
      throw new Error("Invalid file type.");
  }
};

export default getFormatFromContentType;
