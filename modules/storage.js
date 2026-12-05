/**
 * Storage Module
 * Handles all state persistence for domains, discovered event listeners, and settings.
 */

import {
  STORAGE_KEYS,
  DEFAULT_SETTINGS,
  FOCUS_VISIBILITY_EVENTS
} from "../config/settings.js";

/**
 * Normalize raw user input (URL, origin, or hostname) into a clean hostname string
 * without protocol, credentials, `www.`, port, path, or trailing dots.
 * e.g. "https://www.Example.com:8443/exam/123" -> "example.com"
 *      "http://localhost:5173/app" -> "localhost"
 */
export function normalizeDomain(rawInput) {
  if (!rawInput || typeof rawInput !== "string") return "";
  let trimmed = rawInput.trim();
  if (!trimmed) return "";

  let hostname = "";
  try {
    const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(withProto);
    hostname = parsed.hostname || "";
  } catch (_) {
    hostname = trimmed
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .split("/")[0]
      .split("?")[0]
      .split("#")[0];
    if (hostname.includes("@")) {
      hostname = hostname.split("@").pop();
    }
    if (hostname.startsWith("[")) {
      const closeIdx = hostname.indexOf("]");
      if (closeIdx !== -1) {
        hostname = hostname.slice(0, closeIdx + 1);
      }
    } else if (hostname.includes(":")) {
      hostname = hostname.split(":")[0];
    }
  }

  hostname = hostname
    .trim()
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.+$/, "");

  if (!hostname || /\s/.test(hostname)) return "";
  return hostname;
}

/**
 * Build valid Chrome match patterns for a normalized domain.
 * Avoids invalid `*.localhost` or `*.127.0.0.1` patterns that would cause
 * `chrome.scripting.registerContentScripts` to throw and skip registration.
 */
export function buildMatchPatterns(domain) {
  const clean = normalizeDomain(domain);
  if (!clean) return [];

  const isIpV4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(clean);
  const isIpV6 = clean.startsWith("[") && clean.endsWith("]");
  const isLocalhost = clean === "localhost" || clean.endsWith(".localhost");

  if (isIpV4 || isIpV6 || isLocalhost) {
    return [`*://${clean}/*`];
  }
  return [`*://*.${clean}/*`, `*://${clean}/*`];
}

/**
 * Match a page's hostname (e.g. "app.example.com") to a configured domain (e.g. "example.com").
 */
export function findMatchingDomain(hostname, domainsData) {
  if (!hostname || !domainsData) return null;
  const cleanHost = normalizeDomain(hostname);
  if (!cleanHost) return null;

  if (domainsData[cleanHost]) {
    return cleanHost;
  }

  // Sort by length descending so more specific subdomains match first
  const sorted = Object.keys(domainsData).sort((a, b) => b.length - a.length);
  for (const rawDomain of sorted) {
    const cleanConfigured = normalizeDomain(rawDomain);
    if (!cleanConfigured) continue;
    if (cleanHost === cleanConfigured || cleanHost.endsWith(`.${cleanConfigured}`)) {
      return rawDomain;
    }
  }
  return null;
}

/**
 * Determine initial ON/OFF state for a newly discovered event listener based on settings.
 * Returns true for ON (enabled) and false for OFF (disabled).
 */
export function getInitialEventState(eventName, settings) {
  if (settings.autoDisableFocusEvents && FOCUS_VISIBILITY_EVENTS.includes(eventName)) {
    return false;
  }
  return Boolean(settings.defaultNewListenerState);
}

/**
 * Migrate legacy v1.0 `disabledDomains` array from chrome.storage.sync if present,
 * and sanitize any v2.0.0 domain keys that contained ports or `www.`.
 */
export async function migrateLegacyStorage() {
  try {
    const localData = await chrome.storage.local.get([
      STORAGE_KEYS.DOMAINS_DATA,
      STORAGE_KEYS.SETTINGS
    ]);

    const settings = {
      ...DEFAULT_SETTINGS,
      ...(localData[STORAGE_KEYS.SETTINGS] || {})
    };

    let domainsData = localData[STORAGE_KEYS.DOMAINS_DATA];
    let needsSave = false;

    if (!domainsData) {
      domainsData = {};
      try {
        const syncData = await chrome.storage.sync.get({
          [STORAGE_KEYS.LEGACY_DOMAINS]: []
        });
        const legacyDomains = syncData[STORAGE_KEYS.LEGACY_DOMAINS] || [];

        for (const rawDomain of legacyDomains) {
          const domain = normalizeDomain(rawDomain);
          if (domain && !domainsData[domain]) {
            domainsData[domain] = createDomainEntry(settings);
          }
        }
      } catch (_) {
        // Ignore sync storage errors
      }
      needsSave = true;
    } else {
      // Repair any previously stored keys that included `:port`, `www.`, or uppercase characters
      const repaired = {};
      for (const [rawKey, entry] of Object.entries(domainsData)) {
        const cleanKey = normalizeDomain(rawKey);
        if (!cleanKey) {
          needsSave = true;
          continue;
        }
        if (cleanKey !== rawKey) {
          needsSave = true;
        }
        if (!repaired[cleanKey]) {
          repaired[cleanKey] = {
            listeners: { ...(entry && entry.listeners ? entry.listeners : {}) },
            expanded: Boolean(entry && entry.expanded),
            addedAt: (entry && entry.addedAt) || Date.now()
          };
        } else {
          repaired[cleanKey].listeners = {
            ...(entry && entry.listeners ? entry.listeners : {}),
            ...repaired[cleanKey].listeners
          };
          repaired[cleanKey].expanded =
            repaired[cleanKey].expanded || Boolean(entry && entry.expanded);
        }
      }
      domainsData = repaired;
      if (!localData[STORAGE_KEYS.SETTINGS]) {
        needsSave = true;
      }
    }

    if (needsSave) {
      await chrome.storage.local.set({
        [STORAGE_KEYS.DOMAINS_DATA]: domainsData,
        [STORAGE_KEYS.SETTINGS]: settings
      });
    }

    return { domainsData, settings };
  } catch (err) {
    console.error("[ListenerController] Storage migration error:", err);
    return { domainsData: {}, settings: { ...DEFAULT_SETTINGS } };
  }
}

/**
 * Create a fresh domain entry structure.
 */
export function createDomainEntry(settings = DEFAULT_SETTINGS) {
  const listeners = {};
  if (settings.seedFocusEventsOnAdd) {
    for (const evt of FOCUS_VISIBILITY_EVENTS) {
      listeners[evt] = getInitialEventState(evt, settings);
    }
  }
  return {
    listeners,
    expanded: true,
    addedAt: Date.now()
  };
}

/**
 * Get all domains data and settings.
 */
export async function getState() {
  const data = await chrome.storage.local.get({
    [STORAGE_KEYS.DOMAINS_DATA]: {},
    [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS
  });

  return {
    domainsData: data[STORAGE_KEYS.DOMAINS_DATA] || {},
    settings: { ...DEFAULT_SETTINGS, ...(data[STORAGE_KEYS.SETTINGS] || {}) }
  };
}

/**
 * Add a new domain to the list.
 */
export async function addDomain(rawDomain) {
  const domain = normalizeDomain(rawDomain);
  if (!domain) return { added: false, domain: "" };

  const { domainsData, settings } = await getState();
  if (domainsData[domain]) {
    return { added: false, domain, domainsData };
  }

  domainsData[domain] = createDomainEntry(settings);
  await chrome.storage.local.set({ [STORAGE_KEYS.DOMAINS_DATA]: domainsData });
  return { added: true, domain, domainsData };
}

/**
 * Remove a domain from the list.
 */
export async function removeDomain(domain) {
  const { domainsData } = await getState();
  if (domainsData[domain]) {
    delete domainsData[domain];
    await chrome.storage.local.set({ [STORAGE_KEYS.DOMAINS_DATA]: domainsData });
  }
  return domainsData;
}

/**
 * Toggle or set the expanded UI state for a domain box.
 */
export async function setDomainExpanded(domain, expanded) {
  const { domainsData } = await getState();
  if (!domainsData[domain]) return domainsData;

  domainsData[domain].expanded = Boolean(expanded);
  await chrome.storage.local.set({ [STORAGE_KEYS.DOMAINS_DATA]: domainsData });
  return domainsData;
}

/**
 * Toggle a single event listener ON (true) or OFF (false) for a specific domain.
 */
export async function setEventListenerState(domain, eventName, isEnabled) {
  const { domainsData } = await getState();
  if (!domainsData[domain]) return domainsData;

  if (!domainsData[domain].listeners) {
    domainsData[domain].listeners = {};
  }
  domainsData[domain].listeners[eventName] = Boolean(isEnabled);

  await chrome.storage.local.set({ [STORAGE_KEYS.DOMAINS_DATA]: domainsData });
  return domainsData;
}

/**
 * Set all discovered event listeners for a domain to ON (true) or OFF (false).
 */
export async function setAllListenersForDomain(domain, isEnabled) {
  const { domainsData } = await getState();
  if (!domainsData[domain] || !domainsData[domain].listeners) return domainsData;

  const enabled = Boolean(isEnabled);
  for (const eventName of Object.keys(domainsData[domain].listeners)) {
    domainsData[domain].listeners[eventName] = enabled;
  }

  await chrome.storage.local.set({ [STORAGE_KEYS.DOMAINS_DATA]: domainsData });
  return domainsData;
}

/**
 * Resolve which configured domain applies to a frame, checking the frame's own hostname
 * first and falling back to the parent tab's top-level hostname (critical for `about:blank`,
 * `srcdoc`, `blob:`, and cross-origin embedded iframes inside a configured site).
 */
export function resolveMatchingDomain(frameHostname, tabUrl, domainsData) {
  const byFrame = findMatchingDomain(frameHostname, domainsData);
  if (byFrame) return byFrame;

  if (tabUrl && typeof tabUrl === "string") {
    try {
      const parsed = new URL(tabUrl);
      const byTab = findMatchingDomain(parsed.hostname, domainsData);
      if (byTab) return byTab;
    } catch (_) {
      const byTabRaw = findMatchingDomain(tabUrl, domainsData);
      if (byTabRaw) return byTabRaw;
    }
  }
  return null;
}

/**
 * Merge newly discovered event listener names reported from a visited website into storage.
 * Preserves existing user on/off choices for already-known event names.
 */
export async function registerDiscoveredEvents(frameHostname, eventNames = [], tabUrl = "") {
  if (!Array.isArray(eventNames) || eventNames.length === 0) {
    return { updated: false, matched: false };
  }

  const { domainsData, settings } = await getState();
  const matchedDomain = resolveMatchingDomain(frameHostname, tabUrl, domainsData);
  if (!matchedDomain || !domainsData[matchedDomain]) {
    return { updated: false, matched: false, settings };
  }

  const entry = domainsData[matchedDomain];
  if (!entry.listeners) {
    entry.listeners = {};
  }

  let hasNew = false;
  const acceptedEvents = [];

  for (const rawName of eventNames) {
    if (typeof rawName !== "string") continue;
    const name = rawName.trim();
    if (!name || name.startsWith("__cheaptrick_")) continue;

    acceptedEvents.push(name);
    if (typeof entry.listeners[name] !== "boolean") {
      entry.listeners[name] = getInitialEventState(name, settings);
      hasNew = true;
    }
  }

  if (hasNew) {
    await chrome.storage.local.set({ [STORAGE_KEYS.DOMAINS_DATA]: domainsData });
  }

  return {
    updated: hasNew,
    matched: true,
    domain: matchedDomain,
    domainConfig: entry,
    acceptedEvents,
    settings
  };
}

/**
 * Update extension settings.
 */
export async function updateSettings(partialSettings) {
  const { settings } = await getState();
  const updated = { ...settings, ...partialSettings };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: updated });
  return updated;
}
