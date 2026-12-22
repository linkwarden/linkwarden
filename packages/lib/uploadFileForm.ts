import { ArchivedFormat } from "@linkwarden/types/global";
import { PostLinkSchemaType } from "./schemaValidation";
import getFormatFromContentType from "./getFormatFromContentType";
import {
  getSavedPageTitle,
  getSavedPageUrl,
  SAVED_PAGE_HEAD_BYTES,
} from "./savedPage";

// The POST /api/v1/archives request that creates a Link from a file and the
// Link's details in one go.
//
// An HTML file that says which page it was saved from gets that page's
// address, and is preserved from the file like a SingleFile upload, named
// after the page's title or else its address. Without one it's kept as a file
// of its own, like a PDF, which the server names after the file.
export const uploadFileForm = async (link: PostLinkSchemaType, file: File) => {
  const format = getFormatFromContentType(file.type);

  const head =
    format === ArchivedFormat.monolith
      ? await file.slice(0, SAVED_PAGE_HEAD_BYTES).text()
      : "";
  const url = head ? getSavedPageUrl(head) : null;
  const name = link.name || (url ? getSavedPageTitle(head) || url : null);

  const body = new FormData();
  body.append("file", file);
  if (url) body.append("url", url);
  if (name) body.append("name", name);
  if (link.description) body.append("description", link.description);
  if (link.collection?.id)
    body.append("collectionId", String(link.collection.id));
  else if (link.collection?.name)
    body.append("collectionName", link.collection.name);
  for (const tag of link.tags ?? []) body.append("tags", tag.name);

  return { path: `/api/v1/archives?format=${format}`, body };
};
