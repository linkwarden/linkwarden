import { isUtf8 } from "buffer";

// HTML that is valid UTF-8 is sent as UTF-8, so a file that doesn't say so
// isn't read as windows-1252. An uploaded file in another encoding is left to
// its own <meta charset>.
export default function archiveContentType(
  contentType: string,
  file: Buffer | string
) {
  if (contentType !== "text/html") return contentType;

  return typeof file === "string" || isUtf8(file)
    ? "text/html; charset=utf-8"
    : "text/html";
}
