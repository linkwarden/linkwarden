import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeleteObjectsCommand,
  ListObjectsCommand,
} from "@aws-sdk/client-s3";

type StoredObject = { Key: string };

const bucketObjects = new Map<string, StoredObject>();

const deleteCalls: string[][] = [];
const listPrefixes: string[] = [];

const fakeS3Client = {
  send: vi.fn(async (command: ListObjectsCommand | DeleteObjectsCommand) => {
    if (command instanceof ListObjectsCommand) {
      const prefix = command.input.Prefix as string;
      listPrefixes.push(prefix);

      // Plain S3 prefix semantics: every key that starts with the string.
      const Contents = [...bucketObjects.values()].filter(({ Key }) =>
        Key?.startsWith(prefix)
      );

      return Contents.length ? { Contents } : {};
    }

    if (command instanceof DeleteObjectsCommand) {
      const keys = (command.input.Delete?.Objects ?? []).map(
        ({ Key }) => Key as string
      );
      deleteCalls.push(keys);
      keys.forEach((key) => bucketObjects.delete(key));
      return {};
    }

    throw new Error("unexpected command");
  }),
};

vi.mock("./s3Client", () => ({
  default: fakeS3Client,
}));

const { removeFolder } = await import("./removeFolder");

describe("removeFolder", () => {
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

  const seedBucket = () => {
    bucketObjects.clear();
    deleteCalls.length = 0;
    listPrefixes.length = 0;

    [
      "archives/13/100.pdf",
      "archives/13/preview.jpg",
      "archives/130/200.pdf",
      "archives/130/preview.jpg",
      "archives/preview/13/preview.jpg",
      "archives/preview/130/preview.jpg",
    ].forEach((Key) => bucketObjects.set(Key, { Key }));
  };

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.SPACES_BUCKET_NAME;
  });

  it("deletes only the files of the collection being removed", async () => {
    process.env.SPACES_BUCKET_NAME = "bucket";
    seedBucket();

    await removeFolder({ filePath: "archives/13" });

    expect(listPrefixes).toEqual(["archives/13/"]);
    expect(deleteCalls.flat().sort()).toEqual([
      "archives/13/100.pdf",
      "archives/13/preview.jpg",
    ]);
    expect([...bucketObjects.keys()].sort()).toEqual(
      [
        "archives/130/200.pdf",
        "archives/130/preview.jpg",
        "archives/preview/13/preview.jpg",
        "archives/preview/130/preview.jpg",
      ].sort()
    );
  });

  it("skips the delete request when the prefix matches nothing", async () => {
    process.env.SPACES_BUCKET_NAME = "bucket";
    bucketObjects.clear();
    deleteCalls.length = 0;

    await removeFolder({ filePath: "archives/13" });

    expect(deleteCalls).toEqual([]);
  });
});
