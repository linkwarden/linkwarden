import type { NextApiRequest, NextApiResponse } from "next";
import formidable from "formidable";
import fs from "fs";
import { createFile, createFolder, removeFiles } from "@linkwarden/filesystem";
import { generatePreview } from "@linkwarden/lib/generatePreview";
import verifyUser from "@/lib/api/verifyUser";
import { prisma } from "@linkwarden/prisma";
import {
  PostLinkSchema,
  UploadFileSchema,
} from "@linkwarden/lib/schemaValidation";
import isDemoMode from "@/lib/api/isDemoMode";
import getSuffixFromFormat from "@/lib/shared/getSuffixFromFormat";
import setCollection from "@/lib/api/setCollection";
import fetchTitleAndHeaders from "@/lib/shared/fetchTitleAndHeaders";
import { isUrlSafeForServerSideFetch } from "@linkwarden/lib/ssrf";
import { ArchivedFormat } from "@linkwarden/types/global";
import { nextCollectionOrder } from "@linkwarden/lib/linkOrder";
import { hasPassedLimit } from "@linkwarden/lib/verifyCapacity";
import getLinkTypeFromFormat from "@linkwarden/lib/getLinkTypeFromFormat";
import captureEvent from "@/lib/api/captureEvent";

export const config = {
  api: {
    bodyParser: false,
  },
};

/** ------------------ */
/** Helper Functions   */
/** ------------------ */

// A refusal whose message is meant for the person uploading. Any other error
// is answered without its details, which can hold the database's message.
class UploadError extends Error {}

// formidable's error codes, from formidable/src/FormidableError.js
const FORMIDABLE_EMPTY_FILE = [1008, 1010];
const FORMIDABLE_FILE_TOO_LARGE = [1009, 1016];
const FORMIDABLE_TOO_MANY_FILES = 1015;

function parseErrorMessage(error: any, maxMB: number) {
  if (FORMIDABLE_EMPTY_FILE.includes(error?.code))
    return "Sorry, we couldn't process your file because it's empty.";

  if (FORMIDABLE_FILE_TOO_LARGE.includes(error?.code))
    return `Sorry, we couldn't process your file. Please ensure it doesn't exceed ${maxMB}MB.`;

  if (error?.code === FORMIDABLE_TOO_MANY_FILES)
    return "Sorry, only one file can be uploaded at a time.";

  return "Sorry, we couldn't process your file.";
}

// Common validation for file size and type
function validateFile(
  file: formidable.File,
  maxMB: number,
  allowedTypes: string[]
) {
  if (!allowedTypes.includes(file.mimetype || "")) {
    throw new UploadError(
      `Sorry, we couldn't process your file. Please ensure it's in [${allowedTypes.join(
        ", "
      )}] format.`
    );
  }

  const fileBuffer = fs.readFileSync(file.filepath);
  if (Buffer.byteLength(fileBuffer as any) > 1024 * 1024 * maxMB) {
    throw new UploadError(
      `Sorry, we couldn't process your file. Please ensure it doesn't exceed ${maxMB}MB.`
    );
  }

  return fileBuffer;
}

// The Link's fields, sent next to the file as `url`, `name`, `description`,
// `collectionId` or `collectionName`, and one `tags` field per tag
function readLinkFields(fields: formidable.Fields) {
  const field = (key: string) => fields[key]?.[0];

  const collectionId = field("collectionId");
  if (
    collectionId &&
    !(/^[1-9]\d*$/.test(collectionId) && Number(collectionId) <= 2147483647)
  )
    throw new UploadError("Error: Expected a collection id [collectionId]");

  const dataValidation = PostLinkSchema.safeParse({
    url: field("url"),
    name: field("name"),
    description: field("description"),
    collection: {
      id: collectionId ? Number(collectionId) : undefined,
      name: field("collectionName") || undefined,
    },
    tags: (fields.tags ?? [])
      .filter((name) => name.trim())
      .map((name) => ({ name })),
  });

  if (!dataValidation.success) {
    const issue = dataValidation.error.issues[0];
    throw new UploadError(`Error: ${issue.message} [${issue.path.join(", ")}]`);
  }

  return dataValidation.data;
}

// A Link the user already has with the same address, the way POST
// /api/v1/links looks for one
async function findDuplicateLink(userId: number, address: string) {
  const url = address.trim().replace(/\/+$/, "");
  const hasWwwPrefix = url.includes(`://www.`);
  const urlWithoutWww = hasWwwPrefix ? url.replace(`://www.`, "://") : url;
  const urlWithWww = hasWwwPrefix ? url : url.replace("://", `://www.`);

  return prisma.link.findFirst({
    where: {
      OR: [{ url: urlWithWww }, { url: urlWithoutWww }],
      collection: {
        ownerId: userId,
      },
    },
  });
}

/** ------------------ */
/** Route Handlers     */
/** ------------------ */

async function handlePost(req: NextApiRequest, res: NextApiResponse) {
  if (isDemoMode()) {
    return res.status(400).json({
      response:
        "This action is disabled because this is a read-only demo of Linkwarden.",
    });
  }

  const format = Number(req.query.format);
  const suffix = getSuffixFromFormat(format);
  const isPreview = Boolean(req.query.preview);

  if (!suffix) {
    return res.status(401).json({ response: "Missing format" });
  }

  if (format === ArchivedFormat.readability) {
    return res
      .status(400)
      .json({ response: "This format cannot be uploaded." });
  }

  const user = await verifyUser({ req, res });
  if (!user) return; // verifyUser already handles the response on failure

  if (await hasPassedLimit(user.id, 1)) {
    return res.status(400).json({
      response: `Your subscription has reached the maximum number of links allowed.`,
    });
  }

  const NEXT_PUBLIC_MAX_FILE_BUFFER = Number(
    process.env.NEXT_PUBLIC_MAX_FILE_BUFFER || 10
  );

  const form = formidable({
    maxFiles: 1,
    maxFileSize: NEXT_PUBLIC_MAX_FILE_BUFFER * 1024 * 1024,
    maxFieldsSize: 1024 * 1024,
  });

  // Every file formidable starts writing, so none is left in the temporary
  // folder, whichever field it came in or however the upload ends
  const temporaryFiles: string[] = [];
  form.on("fileBegin", (_name, file) => temporaryFiles.push(file.filepath));
  const removeTemporaryFiles = () =>
    temporaryFiles.forEach((filepath) =>
      fs.promises.unlink(filepath).catch(() => {})
    );

  let fields: formidable.Fields;
  let files: formidable.Files;

  try {
    [fields, files] = await form.parse(req);
  } catch (error) {
    removeTemporaryFiles();
    return res.status(400).json({
      response: parseErrorMessage(error, NEXT_PUBLIC_MAX_FILE_BUFFER),
    });
  }

  const file = files.file?.[0];

  try {
    if (!file) {
      throw new UploadError(
        `Sorry, we couldn't process your file. Please send it in the "file" field.`
      );
    }

    const link = readLinkFields(fields);
    const url = link.url;

    // Validate input against Zod schema
    const dataValidation = UploadFileSchema.safeParse({
      format,
      file: files.file,
      url,
    });
    if (!dataValidation.success) {
      const issue = dataValidation.error.issues[0];
      throw new UploadError(
        `Error: ${issue.message} [${issue.path.join(", ")}]`
      );
    }

    // Check file type and size.
    const allowedMIMETypesByFormat: Record<number, string[]> = {
      [ArchivedFormat.png]: ["image/png"],
      [ArchivedFormat.jpeg]: ["image/jpg", "image/jpeg"],
      [ArchivedFormat.pdf]: ["application/pdf"],
      [ArchivedFormat.monolith]: ["text/html"],
    };

    const fileBuffer = validateFile(
      file,
      NEXT_PUBLIC_MAX_FILE_BUFFER,
      allowedMIMETypesByFormat[format] ?? []
    );

    if (url && user.preventDuplicateLinks) {
      if (await findDuplicateLink(user.id, url))
        return res.status(409).json({ response: "Link already exists" });
    }

    const collection = await setCollection({
      userId: user.id,
      collectionId: link.collection?.id,
      collectionName: link.collection?.name,
    });

    if (!collection) {
      return res
        .status(400)
        .json({ response: "Collection is not accessible." });
    }

    const { mimetype } = file;
    const isPDF = mimetype?.includes("pdf");
    const isImage = mimetype?.includes("image");
    const isHTML = mimetype === "text/html";

    const shouldFetchUrl = url ? await isUrlSafeForServerSideFetch(url) : false;

    const { title = "" } =
      !link.name && url && (shouldFetchUrl || isHTML)
        ? await fetchTitleAndHeaders(
            url,
            isHTML && !isPreview ? fileBuffer.toString("utf-8") : undefined
          )
        : {};

    const collectionOrder = await nextCollectionOrder(collection.id);

    const newLink = await prisma.link.create({
      data: {
        name: link.name || (url ? title : file.originalFilename) || "",
        description: link.description,
        // A file without an address is a Link of its own kind, like a PDF
        type: url || isPreview ? undefined : getLinkTypeFromFormat(format),
        collectionOrder,
        createdBy: {
          connect: {
            id: user.id,
          },
        },
        collection: {
          connect: {
            id: collection.id,
          },
        },
        tags: {
          connectOrCreate: link.tags?.map((tag) => ({
            where: {
              name_ownerId: {
                name: tag.name.trim(),
                ownerId: collection.ownerId,
              },
            },
            create: {
              name: tag.name.trim(),
              owner: {
                connect: {
                  id: collection.ownerId,
                },
              },
            },
          })),
        },
        url,

        // temporarily prevent archiveHandler and other processes from overwriting the file while we're uploading it
        lastPreserved: new Date(0).toISOString(),
        aiTagged: true,
        indexVersion: 1,
      },
    });

    const filePath = `archives/${collection.id}/${newLink.id + suffix}`;

    // The worker won't open an address the server can't fetch, so nothing
    // else is made for it, like POST /api/v1/links does
    const unfetchable = Boolean(url && !shouldFetchUrl);
    const stored = (isFormat: boolean) =>
      isFormat && !isPreview
        ? filePath
        : unfetchable
          ? "unavailable"
          : undefined;

    try {
      let previewMade = false;

      if (isImage) {
        createFolder({ filePath: `archives/preview/${collection.id}` });
        previewMade = await generatePreview(
          fileBuffer,
          collection.id,
          newLink.id
        );
      }

      // createFile returns false for a failed write instead of throwing
      if (
        !isPreview &&
        (await createFile({ filePath, data: fileBuffer })) === false
      ) {
        throw new UploadError(
          "Sorry, we couldn't store your file. Please try again."
        );
      }

      const updatedLink = await prisma.link.update({
        where: { id: newLink.id },
        data: {
          preview:
            isPDF ||
            (isHTML && !url && !isPreview) ||
            (unfetchable && !previewMade)
              ? "unavailable"
              : undefined,
          image: stored(Boolean(isImage)),
          pdf: stored(Boolean(isPDF)),
          monolith: stored(isHTML),
          readable: unfetchable ? "unavailable" : undefined,
          clientSide: true,
          updatedAt: new Date().toISOString(),

          lastPreserved: unfetchable ? new Date().toISOString() : null,
          aiTagged: false,
          indexVersion: null,
        },
        include: { tags: true, collection: true },
      });

      captureEvent({
        req,
        user,
        event: "link_created",
        properties: { type: isPDF ? "pdf" : isImage ? "image" : "webpage" },
      });

      return res.status(200).json({ response: updatedLink });
    } catch (error) {
      // Leave nothing behind for a file that couldn't be stored
      await prisma.link.delete({ where: { id: newLink.id } }).catch(() => {});
      await removeFiles(newLink.id, collection.id).catch(() => {});
      throw error;
    }
  } catch (error) {
    if (error instanceof UploadError)
      return res.status(400).json({ response: error.message });

    console.error("Error creating a Link from a file:", error);
    return res.status(500).json({ response: "Server Error" });
  } finally {
    removeTemporaryFiles();
  }
}

/** ------------------ */
/** Main API Handler   */
/** ------------------ */

export default async function Index(req: NextApiRequest, res: NextApiResponse) {
  const method = req.method;

  try {
    switch (method) {
      case "POST":
        await handlePost(req, res);
        break;
      default:
        return res.status(405).json({ response: "Method not allowed" });
    }
  } catch (error) {
    console.error("Error creating a Link from a file:", error);
    return res.status(500).json({ response: "Server Error" });
  }
}
