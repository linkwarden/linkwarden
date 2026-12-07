import { JSDOM, VirtualConsole } from "jsdom";
import { readFile } from "@linkwarden/filesystem";
import { Link } from "@linkwarden/prisma/client";
import handleReadability from "./handleReadability";

// Saved pages are mostly UTF-8, whether or not they say so. Anything else is
// read the way a browser reads it, by its BOM or <meta charset>.
const decodeHtml = (file: Buffer) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(file);
  } catch {
    return new JSDOM(file, {
      virtualConsole: new VirtualConsole(),
    }).serialize();
  }
};

// Makes the reader view of an HTML file uploaded as its own Link, from the
// file alone, with no browser or network
const handleUploadedHtml = async (link: Link) => {
  // Where the file is now. Moving the Link to another Collection moves the
  // file without updating the path saved with it.
  const filePath = `archives/${link.collectionId}/${link.id}.html`;

  const { file, contentType, status } = await readFile(filePath);

  if (status !== 200 || contentType !== "text/html" || !Buffer.isBuffer(file))
    return console.log(
      `Error making the reader view of uploaded Link ${link.id}: its file couldn't be read.`
    );

  await handleReadability(decodeHtml(file), link);
};

export default handleUploadedHtml;
