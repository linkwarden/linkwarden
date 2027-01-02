import { getStorageItem, setStorageItem } from './utils.ts';
import { configType } from './validators/config.ts';

const DEFAULTS: configType = {
  baseUrl: '',
  apiKey: '',
  defaultCollection: 'Unorganized',
  syncBookmarks: false,
};

const CONFIG_KEY = 'linkwarden_config';

// The instance address as requests are built from it: no trailing slash, and
// written out the way the browser reads it. The URL check on the options form
// passes "https:/example.com", which browsers read as https://example.com but
// axios refuses, failing every request.
export function normalizeBaseUrl(baseUrl: string) {
  if (!baseUrl) return baseUrl;

  const url = new URL(baseUrl.trim());
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

export async function getConfig(): Promise<configType> {
  const saved = await getStorageItem(CONFIG_KEY);
  if (!saved) return DEFAULTS;

  // Also mends an address saved before it was normalized.
  const config: configType = JSON.parse(saved);
  return { ...config, baseUrl: normalizeBaseUrl(config.baseUrl) };
}

export async function saveConfig(config: configType) {
  return await setStorageItem(CONFIG_KEY, JSON.stringify(config));
}

export async function isConfigured() {
  const config = await getConfig();
  return (
    !!config.baseUrl &&
    config.baseUrl !== '' &&
    !!config.apiKey &&
    config.apiKey !== ''
  );
}

export async function clearConfig() {
  return await setStorageItem(
    CONFIG_KEY,
    JSON.stringify({
      baseUrl: '',
      apiKey: '',
      defaultCollection: 'Unorganized',
      syncBookmarks: false,
    })
  );
}
