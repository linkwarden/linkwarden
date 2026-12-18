import { HeadObjectCommand } from "@aws-sdk/client-s3";
import fs from "fs";
import path from "path";
import s3Client from "./s3Client";
import { storageFolder } from "./storageFolder";

export async function fileExists(filePath: string): Promise<boolean> {
  if (s3Client) {
    try {
      await s3Client.send(
        new HeadObjectCommand({
          Bucket: process.env.SPACES_BUCKET_NAME!,
          Key: filePath,
        })
      );

      return true;
    } catch {
      return false;
    }
  }

  const creationPath = path.join(storageFolder(), filePath);

  return fs.existsSync(creationPath);
}
