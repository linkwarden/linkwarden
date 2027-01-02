import { getPickerSize } from "../../@/lib/pickerSize";
import type { PickerData } from "../../@/lib/pickerData";

export async function openPicker(browser: typeof chrome, data: PickerData) {
  const key = `tab-picker-${crypto.randomUUID()}`;
  const size = await getPickerSize(browser);
  await browser.storage.session.set({ [key]: data });
  try {
    await browser.windows.create({
      url: browser.runtime.getURL(
        `src/pages/Picker/picker.html?key=${encodeURIComponent(key)}`
      ),
      type: "popup",
      ...size,
    });
  } catch (error) {
    await browser.storage.session.remove(key);
    throw error;
  }
}
