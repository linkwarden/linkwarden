import { moveFile } from "./moveFile";
import { removeFile } from "./removeFile";
import { imageExtensions } from "@linkwarden/types/imageFormats";

const removeFiles = async (linkId: number, collectionId: number) => {
  // PDF
  await removeFile({
    filePath: `archives/${collectionId}/${linkId}.pdf`,
  });
  // Images
  await Promise.all(
    imageExtensions.map((extension) =>
      removeFile({
        filePath: `archives/${collectionId}/${linkId}.${extension}`,
      })
    )
  );
  // HTML
  await removeFile({
    filePath: `archives/${collectionId}/${linkId}.html`,
  });
  // Preview
  await removeFile({
    filePath: `archives/preview/${collectionId}/${linkId}.jpeg`,
  });
  // Readability
  await removeFile({
    filePath: `archives/${collectionId}/${linkId}_readability.json`,
  });
};

const moveFiles = async (linkId: number, from: number, to: number) => {
  await moveFile(
    `archives/${from}/${linkId}.pdf`,
    `archives/${to}/${linkId}.pdf`
  );

  await Promise.all(
    imageExtensions.map((extension) =>
      moveFile(
        `archives/${from}/${linkId}.${extension}`,
        `archives/${to}/${linkId}.${extension}`
      )
    )
  );

  await moveFile(
    `archives/${from}/${linkId}.html`,
    `archives/${to}/${linkId}.html`
  );

  await moveFile(
    `archives/preview/${from}/${linkId}.jpeg`,
    `archives/preview/${to}/${linkId}.jpeg`
  );

  await moveFile(
    `archives/${from}/${linkId}_readability.json`,
    `archives/${to}/${linkId}_readability.json`
  );
};

export { removeFiles, moveFiles };
