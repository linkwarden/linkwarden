import { Browser, Page } from "playwright";
import { prisma } from "@linkwarden/prisma";
import sendToWayback from "./preservationScheme/sendToWayback";
import { AiTaggingMethod } from "@linkwarden/prisma/client";
import fetchHeaders from "./fetchHeaders";
import { createFolder, readFile, removeFiles } from "@linkwarden/filesystem";
import handleMonolith from "./preservationScheme/handleMonolith";
import handleReadability from "./preservationScheme/handleReadability";
import handleArchivePreview from "./preservationScheme/handleArchivePreview";
import handleScreenshotAndPdf, {
  autoScroll,
} from "./preservationScheme/handleScreenshotAndPdf";
import keepDisplayedImages from "./preservationScheme/keepDisplayedImages";
import clearCookieBanners from "./preservationScheme/clearCookieBanners";
import imageHandler from "./preservationScheme/imageHandler";
import pdfHandler from "./preservationScheme/pdfHandler";
import handleUploadedHtml from "./preservationScheme/handleUploadedHtml";
import { LinkWithCollectionOwnerAndTags } from "@linkwarden/types/global";
import { isArchivalTag } from "@linkwarden/lib/isArchivalTag";
import { shortenText } from "@linkwarden/lib/shortenText";
import { ArchivalSettings } from "@linkwarden/types/global";
import { getDefaultContextOptions } from "./browser";
import {
  assertUrlIsSafeForServerSideFetch,
  UnsafeUrlError,
} from "@linkwarden/lib/ssrf";
import protectPageRequests from "./protectPageRequests";

const BROWSER_TIMEOUT = Number(process.env.BROWSER_TIMEOUT) || 5;

export default async function archiveHandler(
  link: LinkWithCollectionOwnerAndTags,
  browser: Browser
) {
  const user = link.collection?.owner;

  const archivalTags = link.tags.filter(isArchivalTag);
  const archivalSettings: ArchivalSettings =
    archivalTags.length > 0
      ? {
          archiveAsScreenshot: archivalTags.some(
            (tag) => tag.archiveAsScreenshot
          ),
          archiveAsMonolith: archivalTags.some((tag) => tag.archiveAsMonolith),
          archiveAsPDF: archivalTags.some((tag) => tag.archiveAsPDF),
          archiveAsReadable: archivalTags.some((tag) => tag.archiveAsReadable),
          archiveAsWaybackMachine: archivalTags.some(
            (tag) => tag.archiveAsWaybackMachine
          ),
          aiTag: archivalTags.some((tag) => tag.aiTag),
        }
      : {
          archiveAsScreenshot: user.archiveAsScreenshot,
          archiveAsMonolith: user.archiveAsMonolith,
          archiveAsPDF: user.archiveAsPDF,
          archiveAsReadable: user.archiveAsReadable,
          archiveAsWaybackMachine: user.archiveAsWaybackMachine,
          aiTag: user.aiTaggingMethod !== AiTaggingMethod.DISABLED,
        };

  // An HTML file uploaded as its own Link only gets a reader view. That takes
  // no browser or network, so it isn't skipped along with them.
  if (!link.url && link.type === "monolith") {
    try {
      if (archivalSettings.archiveAsReadable && !link.readable) {
        // Marked first, so a file that takes the worker down isn't read
        // again after it restarts. A reader view that gets made replaces it.
        await prisma.link.update({
          where: { id: link.id },
          data: { readable: "unavailable" },
        });

        await handleUploadedHtml(link);
      }
    } finally {
      await finishPreservation(link);
    }
    return;
  }

  let skipPreservation =
    (process.env.DISABLE_BROWSER || process.env.DISABLE_PRESERVATION) ===
    "true";

  if (!skipPreservation && link.url) {
    try {
      await assertUrlIsSafeForServerSideFetch(link.url);
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        skipPreservation = true;
      } else {
        throw error;
      }
    }
  }

  if (
    skipPreservation ||
    (!link.url?.startsWith("http://") && !link.url?.startsWith("https://"))
  ) {
    await prisma.link.update({
      where: { id: link.id },
      data: {
        lastPreserved: new Date().toISOString(),
        readable: "unavailable",
        image: "unavailable",
        monolith: "unavailable",
        pdf: "unavailable",
        preview: "unavailable",
        indexVersion: null,
      },
    });
    return;
  }

  const abortController = new AbortController();
  let timeoutId: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      abortController.abort();
      reject(
        new Error(
          `Browser has been open for more than ${BROWSER_TIMEOUT} minutes.`
        )
      );
    }, BROWSER_TIMEOUT * 60000);
  });

  const contextOptions = getDefaultContextOptions();
  const context = await browser.newContext(contextOptions);
  await protectPageRequests(context);
  const page = await context.newPage();

  createFolder({ filePath: `archives/preview/${link.collectionId}` });
  createFolder({ filePath: `archives/${link.collectionId}` });

  try {
    await Promise.race([
      (async () => {
        const { linkType, imageExtension } = await determineLinkType(
          link.id,
          link.url
        );

        // send to archive.org
        if (archivalSettings.archiveAsWaybackMachine && link.url) {
          sendToWayback(link.url);
        }

        if (linkType === "image" && !link.image) {
          await imageHandler(link, imageExtension);
          return;
        } else if (linkType === "pdf" && !link.pdf) {
          await pdfHandler(link);
          return;
        } else if (link.url) {
          await page.goto(link.url, { waitUntil: "domcontentloaded" });

          let showingUpload = false;

          // Handle Monolith being sent in beforehand while making sure other values line up
          if (link.monolith?.endsWith(".html")) {
            // Use Monolith content instead of page
            const file = await readFile(link.monolith);

            if (file.contentType == "text/html") {
              showingUpload = true;
              const fileContent = file.file;

              if (typeof fileContent === "string") {
                await page.setContent(fileContent, {
                  waitUntil: "domcontentloaded",
                });
              } else {
                await page.setContent(fileContent.toString("utf-8"), {
                  waitUntil: "domcontentloaded",
                });
              }
            }
          }

          await waitForPageToSettle(page);

          // An uploaded page is left as the user saved it
          if (!showingUpload && (await clearCookieBanners(page))) {
            await waitForPageToSettle(page);
          }

          const metaDescription = await page.evaluate(() => {
            const description = document.querySelector(
              'meta[name="description"]'
            );
            return description?.getAttribute("content") ?? undefined;
          });

          await prisma.link.update({
            where: { id: link.id },
            data: {
              metaDescription: shortenText(metaDescription?.trim(), 500),
            },
          });

          const content = await page.content();

          // Preview
          if (!link.preview) await handleArchivePreview(link, page);

          // Readability
          if (archivalSettings.archiveAsReadable && !link.readable)
            await handleReadability(content, link);

          const archiveScreenshotOrPdf =
            (archivalSettings.archiveAsScreenshot && !link.image) ||
            (archivalSettings.archiveAsPDF && !link.pdf);
          const archiveMonolith =
            archivalSettings.archiveAsMonolith && !link.monolith && link.url;

          // Images and sections that only load once scrolled to
          if (archiveScreenshotOrPdf || archiveMonolith) {
            await scrollThroughPage(page);
          }

          // Screenshot/PDF
          if (archiveScreenshotOrPdf) {
            await handleScreenshotAndPdf(link, page, archivalSettings);
          }

          // Monolith
          if (archiveMonolith) {
            await page.evaluate(keepDisplayedImages).catch((err) => {
              console.error(err);
            });

            await page
              .content()
              .then((html) =>
                handleMonolith(link, html, abortController.signal)
              )
              .catch((err) => {
                console.error(err);
              });
          }
        }
      })(),
      timeoutPromise,
    ]);
  } catch (err) {
    console.log("Failed Link:", link.url);
    console.log("Reason:", err);
    throw err;
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }

    await finishPreservation(link);

    await context?.close().catch(() => {});
  }
}

// The HTML at domcontentloaded is often a shell that scripts fill in later, so
// wait (a bounded time) for the page to finish loading and go quiet
async function waitForPageToSettle(page: Page) {
  await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
  await page
    .waitForLoadState("networkidle", { timeout: 5_000 })
    .catch(() => {});
}

// A page that navigates while it's scrolled (a consent tool reloading it once
// its banner is answered, or a refresh tag) stops the scroll. The new page is
// waited for and scrolled once more, rather than failing every format.
async function scrollThroughPage(page: Page) {
  const timeout = Number(process.env.AUTOSCROLL_TIMEOUT) || 30;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.evaluate(autoScroll, timeout);
      return;
    } catch {
      await waitForPageToSettle(page);
    }
  }
}

// Marks the formats still missing as unavailable, or removes the files of a
// Link deleted in the meantime
async function finishPreservation(link: LinkWithCollectionOwnerAndTags) {
  const finalLink = await prisma.link.findUnique({
    where: { id: link.id },
  });

  if (finalLink) {
    await prisma.link.update({
      where: { id: link.id },
      data: {
        lastPreserved: new Date().toISOString(),
        readable: !finalLink.readable ? "unavailable" : undefined,
        image: !finalLink.image ? "unavailable" : undefined,
        monolith: !finalLink.monolith ? "unavailable" : undefined,
        pdf: !finalLink.pdf ? "unavailable" : undefined,
        preview: !finalLink.preview ? "unavailable" : undefined,
        indexVersion: null,
      },
    });
  } else {
    await removeFiles(link.id, link.collectionId);
  }
}

// Determine the type of the link based on its content-type header.
async function determineLinkType(
  linkId: number,
  url?: string | null
): Promise<{
  linkType: "url" | "pdf" | "image";
  imageExtension: "png" | "jpeg";
}> {
  let linkType: "url" | "pdf" | "image" = "url";
  let imageExtension: "png" | "jpeg" = "png";

  if (!url) return { linkType: "url", imageExtension };

  const headers = await fetchHeaders(url);
  const contentType = headers?.get("content-type");

  if (contentType?.includes("application/pdf")) {
    linkType = "pdf";
  } else if (contentType?.startsWith("image")) {
    linkType = "image";
    if (contentType.includes("image/jpeg")) imageExtension = "jpeg";
    else if (contentType.includes("image/png")) imageExtension = "png";
  }

  await prisma.link.update({
    where: { id: linkId },
    data: { type: linkType },
  });

  return { linkType, imageExtension };
}
