import sharp from "sharp";
import { prisma } from "@linkwarden/prisma";
import { createFile } from "@linkwarden/filesystem";

export const generatePreview = async (
  buffer: Buffer,
  collectionId: number,
  linkId: number
): Promise<boolean> => {
  if (buffer && collectionId && linkId) {
    try {
      const processedBuffer = await sharp(buffer)
        .autoOrient()
        .resize({ width: 1000, withoutEnlargement: true })
        .jpeg({ quality: 20 })
        .toBuffer();

      if (
        Buffer.byteLength(processedBuffer) >
        1024 * 1024 * Number(process.env.PREVIEW_MAX_BUFFER || 10)
      ) {
        console.log("Error generating preview: Buffer size exceeded");
        await prisma.link.update({
          where: { id: linkId },
          data: {
            preview: "unavailable",
          },
        });
        return false;
      }

      await createFile({
        data: processedBuffer,
        filePath: `archives/preview/${collectionId}/${linkId}.jpeg`,
      });

      await prisma.link.update({
        where: { id: linkId },
        data: {
          preview: `archives/preview/${collectionId}/${linkId}.jpeg`,
        },
      });

      return true;
    } catch (err) {
      console.error("Error processing the image:", err);
    }
  }

  return false;
};
