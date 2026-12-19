// ExtensionConfig in chrome.storage.local — and nowhere else. The API Key never leaves the
// browser profile: it is not synced, not exported and not read by any page script.
//
// The baseline defaults may come from `config.defaults.json` (built into the extension): a portable,
// non-secret file the viewer can compare against. Anything secret or session-bound in it is ignored.
import { DEFAULT_CONFIG } from "./constants.js";
import { sanitizeImportedConfig, validateConfig } from "./validators.js";

export const CONFIG_KEY = "tbnSubConfig";
/** Beside the config: what the active session was bootstrapped with (not user-editable). */
export const SESSION_META_KEY = "tbnSubSessionMeta";
export const DEFAULTS_FILE = "config.defaults.json";

/** The v1.0 defaults nobody chose: a profile that still has exactly these three moves to the new ones. */
const LEGACY_PACING = Object.freeze({ minHoldMs: 1600, maxHoldMs: 5000, msPerChar: 140 });

/**
 * A small store over a `chrome.storage` area. `area` is injected so the Node tests can pass a fake;
 * `defaultsLoader` (async () => object) lets a test supply the portable defaults file.
 */
export function createConfigStore(area, options = {}) {
  const defaultsLoader = options.defaultsLoader !== undefined
    ? options.defaultsLoader
    : (typeof chrome !== "undefined" && chrome.runtime?.getURL && area === chrome.storage?.local ? fetchDefaults : null);
  let base = DEFAULT_CONFIG;
  let baselineReady = false;
  const ready = (async () => {
    if (typeof defaultsLoader !== "function") {
      baselineReady = true;
      return base;
    }
    try {
      const raw = await defaultsLoader();
      const { patch } = sanitizeImportedConfig(raw, DEFAULT_CONFIG);
      base = { ...DEFAULT_CONFIG, ...patch }; // secrets and session ids can never raise the baseline
    } catch {
      base = DEFAULT_CONFIG; // unreadable file: the built-in defaults are just as good
    }
    baselineReady = true;
    return base;
  })();

  /** v1.0's untouched pacing triple follows the new baseline; a value anyone changed is kept. */
  const migrate = (stored, merged) => {
    if (!stored || typeof stored !== "object") return merged;
    if (Object.prototype.hasOwnProperty.call(stored, "idleClearSeconds")) return merged;
    if (stored.minHoldMs !== LEGACY_PACING.minHoldMs
      || stored.maxHoldMs !== LEGACY_PACING.maxHoldMs
      || stored.msPerChar !== LEGACY_PACING.msPerChar) return merged;
    return { ...merged, minHoldMs: base.minHoldMs, maxHoldMs: base.maxHoldMs, msPerChar: base.msPerChar };
  };

  const read = async () => {
    await ready;
    const stored = (await area.get(CONFIG_KEY))[CONFIG_KEY];
    const merged = migrate(stored, { ...base, ...(stored && typeof stored === "object" ? stored : {}) });
    return validateConfig(merged, base).config;
  };

  const write = async (full) => {
    await ready;
    const result = validateConfig(full, base);
    if (!result.ok) {
      const error = new Error(result.errors.map((item) => item.messageZh).join("；"));
      error.name = "ConfigValidationError";
      error.errors = result.errors;
      throw error;
    }
    await area.set({ [CONFIG_KEY]: result.config });
    return result.config;
  };

  return {
    /** The defaults this store validates against (the portable file when it loaded). */
    async defaults() {
      return ready;
    },
    async load() {
      return read();
    },
    /** Merge `patch` into the stored config; throws when the result would be invalid. */
    async save(patch) {
      return write({ ...(await read()), ...patch });
    },
    /** Replace the whole stored config. */
    async replace(full) {
      return write(full);
    },
    async loadMeta() {
      return (await area.get(SESSION_META_KEY))[SESSION_META_KEY] || null;
    },
    async saveMeta(meta) {
      await area.set({ [SESSION_META_KEY]: meta });
    },
    /**
     * Call `handler(config, previous)` whenever the stored config changes (options page, another
     * tab). `previous` is the config as it was just before, read from the change event itself — so
     * a service worker that this very event woke up still knows what moved — or null when unknown.
     */
    onChanged(handler) {
      // chrome.storage.local.onChanged passes (changes) only; chrome.storage.onChanged passes
      // (changes, areaName). Accepting both is what makes a settings change reach an open tab.
      const listener = (changes, areaName) => {
        if ((areaName !== undefined && areaName !== "local") || !changes || !changes[CONFIG_KEY]) return;
        const change = changes[CONFIG_KEY];
        let previous = null;
        if (change.oldValue && typeof change.oldValue === "object") {
          try {
            previous = validateConfig(change.oldValue, base).config;
          } catch {
            previous = null;
          }
        }
        if (baselineReady) {
          handler(validateConfig(change.newValue, base).config, previous);
          return;
        }
        void ready.then(() => handler(validateConfig(change.newValue, base).config, previous));
      };
      area.onChanged.addListener(listener);
      return () => area.onChanged.removeListener(listener);
    },
  };
}

/** The portable defaults file, fetched once by the browser context that has chrome.runtime. */
async function fetchDefaults() {
  const response = await fetch(chrome.runtime.getURL(DEFAULTS_FILE), { cache: "no-store" });
  if (!response.ok) throw new Error("defaults HTTP " + response.status);
  return response.json();
}

export const configStore = typeof chrome !== "undefined" && chrome.storage?.local
  ? createConfigStore(chrome.storage.local, { defaultsLoader: fetchDefaults })
  : null;
