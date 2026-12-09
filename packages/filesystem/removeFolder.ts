import fs from "fs";
import path from "path";
import s3Client from "./s3Client";
import {
  DeleteObjectsCommand,
  DeleteObjectsCommandInput,
  ListObjectsCommand,
} from "@aws-sdk/client-s3";

async function emptyS3Directory(bucket: string, dir: string) {
  if (s3Client) {
    // S3 prefixes are plain string prefixes, so "archives/13" would also match
    // "archives/130/...". Keep the slash so only this folder is emptied.
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;

    const listParams = {
      Bucket: bucket,
      Prefix: prefix,
    };

    const deleteParams: DeleteObjectsCommandInput = {
      Bucket: bucket,
      Delete: { Objects: [] },
    };

    const listedObjects = await s3Client.send(
      new ListObjectsCommand(listParams)
    );

    if (!listedObjects.Contents?.length) return;

    listedObjects.Contents.forEach(({ Key }) => {
      deleteParams.Delete?.Objects?.push({ Key });
    });

    await s3Client.send(new DeleteObjectsCommand(deleteParams));

    if (listedObjects.IsTruncated) await emptyS3Directory(bucket, dir);
  }
}

export async function removeFolder({ filePath }: { filePath: string }) {
  if (s3Client) {
    try {
      await emptyS3Directory(
        process.env.SPACES_BUCKET_NAME as string,
        filePath
      );
    } catch (err) {
      console.log("Error", err);
    }
  } else {
    const storagePath = process.env.STORAGE_FOLDER || "data";
    const creationPath = path.join(
      process.cwd(),
      "../..",
      storagePath,
      filePath
    );

    try {
      fs.rmdirSync(creationPath, { recursive: true });
    } catch (error) {
      console.log(
        "Collection's archive directory wasn't deleted most likely because it didn't exist..."
      );
    }
  }
}
