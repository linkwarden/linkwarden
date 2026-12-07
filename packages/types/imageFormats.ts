import { ArchivedFormat } from "./global";

export const imageFormats = [
  {
    format: ArchivedFormat.png,
    extension: "png",
    extensionAliases: [],
    mimeType: "image/png",
    mimeTypeAliases: [],
  },
  {
    format: ArchivedFormat.jpeg,
    extension: "jpeg",
    extensionAliases: ["jpg"],
    mimeType: "image/jpeg",
    mimeTypeAliases: ["image/jpg"],
  },
  {
    format: ArchivedFormat.webp,
    extension: "webp",
    extensionAliases: [],
    mimeType: "image/webp",
    mimeTypeAliases: [],
  },
  {
    format: ArchivedFormat.avif,
    extension: "avif",
    extensionAliases: [],
    mimeType: "image/avif",
    mimeTypeAliases: [],
  },
  {
    format: ArchivedFormat.gif,
    extension: "gif",
    extensionAliases: [],
    mimeType: "image/gif",
    mimeTypeAliases: [],
  },
] as const satisfies readonly {
  format: ArchivedFormat;
  extension: string;
  extensionAliases: readonly string[];
  mimeType: string;
  mimeTypeAliases: readonly string[];
}[];

export type ImageFormatEntry = (typeof imageFormats)[number];

export type ImageExtension = ImageFormatEntry["extension"];

export type ImageMimeType = ImageFormatEntry["mimeType"];

export const getExtensions = (imageFormat: ImageFormatEntry): string[] => [
  imageFormat.extension,
  ...imageFormat.extensionAliases,
];

export const getMimeTypes = (imageFormat: ImageFormatEntry): string[] => [
  imageFormat.mimeType,
  ...imageFormat.mimeTypeAliases,
];

export const imageExtensions = imageFormats.flatMap(getExtensions);

export const imageMimeTypes = imageFormats.flatMap(getMimeTypes);

export const getImageFormat = (format?: ArchivedFormat | null) =>
  imageFormats.find((f) => f.format === format);

export const isImageFormat = (format?: ArchivedFormat | null) =>
  getImageFormat(format) !== undefined;

export const getImageFormatFromMimeType = (contentType?: string | null) => {
  const mimeType = contentType?.split(";")[0].trim().toLowerCase();

  return imageFormats.find((f) => getMimeTypes(f).includes(mimeType ?? ""));
};

export const getImageFormatFromPath = (path?: string | null) => {
  const extension = path?.split("?")[0].split(".").pop()?.toLowerCase();

  return imageFormats.find((f) => getExtensions(f).includes(extension ?? ""));
};
