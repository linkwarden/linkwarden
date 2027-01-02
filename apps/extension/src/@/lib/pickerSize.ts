const SIZE_KEY = "linkwarden-picker-size";
const DEFAULT_SIZE = { width: 960, height: 720 };
const RESIZE_INTERVAL = 200;

type Size = typeof DEFAULT_SIZE;

function readSize(value: unknown): Size | undefined {
  if (!value || typeof value !== "object") return;
  const { width, height } = value as Partial<Size>;
  if (
    typeof width === "number" &&
    Number.isSafeInteger(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isSafeInteger(height) &&
    height > 0
  )
    return { width, height };
}

export async function getPickerSize(browser: typeof chrome): Promise<Size> {
  try {
    const values = await browser.storage.local.get(SIZE_KEY);
    return readSize(values[SIZE_KEY]) ?? DEFAULT_SIZE;
  } catch {
    return DEFAULT_SIZE;
  }
}

export function trackPickerSize(browser: typeof chrome, view = window) {
  let timer: number | undefined;
  let lastSaved: Size | undefined;
  let measurement = 0;

  const save = () => {
    const currentMeasurement = ++measurement;
    void browser.windows
      .getCurrent()
      .then(async (current) => {
        if (
          currentMeasurement !== measurement ||
          current.type !== "popup" ||
          current.state !== "normal"
        )
          return;
        const size = readSize(current);
        if (
          !size ||
          (size.width === lastSaved?.width && size.height === lastSaved.height)
        )
          return;
        await browser.storage.local.set({ [SIZE_KEY]: size });
        if (currentMeasurement === measurement) lastSaved = size;
      })
      .catch(() => undefined);
  };

  const flush = () => {
    if (timer === undefined) return;
    view.clearTimeout(timer);
    timer = undefined;
    save();
  };

  const resize = () => {
    if (timer !== undefined) return;
    // Sample at both ends of a resize burst, including a quick resize and close.
    save();
    timer = view.setTimeout(flush, RESIZE_INTERVAL);
  };

  view.addEventListener("resize", resize);
  view.addEventListener("pagehide", flush);
  return () => {
    view.removeEventListener("resize", resize);
    view.removeEventListener("pagehide", flush);
    if (timer !== undefined) view.clearTimeout(timer);
  };
}
