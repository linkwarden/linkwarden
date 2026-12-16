// Runs in the page, through page.evaluate, so it can't use anything from
// outside itself (no imports, no helper functions).
//
// monolith embeds every image a srcset or <picture> offers, which on
// image-heavy pages adds up to hundreds of MB. This leaves each image with only
// the one the browser picked, plus the descriptor and sizes that went with it,
// so it still shows at the same size. Images the browser hasn't picked one for
// (lazy ones it never reached, or ones in a hidden part of the page) keep only
// their smallest, so they still show if the archived page is viewed at a size
// where they appear.
export default function keepDisplayedImages() {
  for (const img of Array.from(document.images)) {
    const chosen = img.currentSrc;

    // monolith can't fetch a blob: URL, so the original attributes stay
    if (chosen.startsWith("blob:")) continue;

    const picture =
      img.parentElement?.tagName === "PICTURE" ? img.parentElement : null;
    const sources = picture
      ? Array.from(picture.children).filter((el) => el.tagName === "SOURCE")
      : [];

    const srcsets: {
      element: Element;
      candidates: { url: string; descriptor: string }[];
    }[] = [];

    for (const element of [...sources, img]) {
      const srcset = element.getAttribute("srcset");
      if (!srcset) continue;

      const candidates: { url: string; descriptor: string }[] = [];
      let position = 0;

      // Splits the srcset the way browsers do: a URL runs to the first space
      // (so commas inside it are kept), and its descriptors run to the next
      // comma outside parentheses
      while (position < srcset.length) {
        while (position < srcset.length && /[\s,]/.test(srcset[position]))
          position++;

        let end = position;
        while (end < srcset.length && !/\s/.test(srcset[end])) end++;

        let url = srcset.slice(position, end);
        let descriptor = "";
        position = end;

        if (url.endsWith(",")) {
          url = url.replace(/,+$/, "");
        } else {
          let depth = 0;
          end = position;

          while (end < srcset.length) {
            if (srcset[end] === "(") depth++;
            else if (srcset[end] === ")") depth--;
            else if (srcset[end] === "," && depth <= 0) break;
            end++;
          }

          descriptor = srcset.slice(position, end).trim();
          position = end + 1;
        }

        if (url) candidates.push({ url, descriptor });
      }

      if (candidates.length) srcsets.push({ element, candidates });
    }

    if (!srcsets.length) continue;

    if (!chosen) {
      for (const { element, candidates } of srcsets) {
        let smallest = candidates[0];
        let smallestSize = Infinity;

        for (const candidate of candidates) {
          // "640w" or "2x"; no descriptor means 1x
          const size = candidate.descriptor
            ? parseFloat(candidate.descriptor)
            : 1;

          if (size < smallestSize) {
            smallest = candidate;
            smallestSize = size;
          }
        }

        element.setAttribute(
          "srcset",
          smallest.descriptor
            ? `${smallest.url} ${smallest.descriptor}`
            : smallest.url
        );
      }

      // The srcset is what shows, so src would only be another copy
      if (img.hasAttribute("srcset")) img.removeAttribute("src");

      continue;
    }

    let match: { descriptor: string; sizes: string | null } | null = null;

    for (const { element, candidates } of srcsets) {
      for (const { url, descriptor } of candidates) {
        try {
          if (new URL(url, document.baseURI).href === chosen) {
            match = { descriptor, sizes: element.getAttribute("sizes") };
            break;
          }
        } catch {}
      }

      if (match) break;
    }

    if (match) {
      img.setAttribute(
        "srcset",
        match.descriptor ? `${chosen} ${match.descriptor}` : chosen
      );

      if (match.sizes) img.setAttribute("sizes", match.sizes);
      else img.removeAttribute("sizes");

      // The srcset is what shows, so src would only be a second copy
      img.removeAttribute("src");
    } else {
      const src = img.getAttribute("src");
      let srcIsChosen = false;

      try {
        srcIsChosen = !!src && new URL(src, document.baseURI).href === chosen;
      } catch {}

      // Where the browser got the image from isn't clear, so leave it be
      if (!srcIsChosen) continue;

      // The browser showed src, which a srcset with no 1x image counts as one
      img.removeAttribute("srcset");
      img.removeAttribute("sizes");
    }

    for (const source of sources) source.remove();
  }
}
