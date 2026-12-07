import { ArchivedFormat } from "@linkwarden/types/global";
import { isImageFormat } from "@linkwarden/types/imageFormats";

const getLinkTypeFromFormat = (
  format: ArchivedFormat
): "image" | "pdf" | "readable" | "monolith" => {
  if (isImageFormat(format)) return "image";

  switch (format) {
    case ArchivedFormat.readability:
      return "readable";
    case ArchivedFormat.monolith:
      return "monolith";
    case ArchivedFormat.pdf:
      return "pdf";
    default:
      throw new Error("Invalid file type.");
  }
};

export default getLinkTypeFromFormat;
