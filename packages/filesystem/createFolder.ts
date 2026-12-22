import fs from "fs";
import path from "path";
import s3Client from "./s3Client";
import { storageFolder } from "./storageFolder";

export function createFolder({ filePath }: { filePath: string }) {
  if (s3Client) {
    // Do nothing, S3 creates directories recursively
  } else {
    const creationPath = path.join(storageFolder(), filePath);

    fs.mkdirSync(creationPath, { recursive: true });
  }
}
