// What a saved HTML file says about the page it came from. Only the start of
// the file is read, which is where saving tools write the page's address.
export const SAVED_PAGE_HEAD_BYTES = 64 * 1024;

const MAX_URL_LENGTH = 2048;

// The comments saving tools write before the page's <head>. An address one
// character over the limit is still matched, so it's turned down rather than
// cut short.
//   SingleFile:      <!-- Page saved with SingleFile \n url: https://… \n saved date: … -->
//   Chrome and Edge: <!-- saved from url=(0021)https://example.com/ -->
//   monolith:        <!-- Saved from https://example.com/ at <date> using monolith v2 -->
const URL_COMMENTS = [
  /<!--\s*Page saved with SingleFile\s+url:\s*(\S{1,2049}?)(?=\s|-->)/i,
  /<!--\s*saved from url=\(\d{1,5}\)(\S{1,2049}?)\s*-->/i,
  /<!--\s*Saved from (\S{1,2049}) at [^>]{0,200}? using monolith/i,
];

// The part before <head> or <body>, so a page that quotes such a comment in
// its content isn't taken for the page it quotes
const prelude = (html: string) => {
  const head = html.slice(0, SAVED_PAGE_HEAD_BYTES);
  const end = head.search(/<(head|body)[\s>]/i);
  return end === -1 ? head.slice(0, 4096) : head.slice(0, end);
};

const isWebUrl = (value: string) => {
  if (value.length > MAX_URL_LENGTH) return false;

  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

// The address of the page a saved HTML file came from, when the tool that
// saved it wrote one in
export const getSavedPageUrl = (html: string): string | null => {
  const start = prelude(html);

  for (const pattern of URL_COMMENTS) {
    const url = start.match(pattern)?.[1]?.trim();
    if (url && isWebUrl(url)) return url;
  }

  return null;
};

// The page's <title> as written, like the server reads it for SingleFile
// uploads
export const getSavedPageTitle = (html: string): string | null => {
  const title = html
    .slice(0, SAVED_PAGE_HEAD_BYTES)
    .match(/<title\b[^>]*>([^<]*)<\/title\s*>/i)?.[1]
    ?.replace(/\s+/g, " ")
    .trim()
    .slice(0, 2048);

  return title || null;
};
