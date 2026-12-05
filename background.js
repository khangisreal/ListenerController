/**
 * ListenerController - Background Service Worker (ES Module v2.2)
 * Coordinates static `document_start` content scripts with live open-tab upgrades,
 * cross-frame tab rescanning, and a single serialized write queue for all storage mutations.
 */

import {
  migrateLegacyStorage,
  getState,
  addDomain,
  removeDomain,
  setDomainExpanded,
  setEventListenerState,
  setAllListenersForDomain,
  updateSettings,
  registerDiscoveredEvents,
  findMatchingDomain,
  resolveMatchingDomain,
  normalizeDomain
} from "./modules/storage.js";

// Single serialized write queue for ALL storage mutations (prevents popup <-> content race conditions)
let writeQueue = Promise.resolve();
function enqueueWrite(taskFn) {
  const next = writeQueue.then(taskFn, taskFn);
  writeQueue = next.catch(() => {});
  return next;
}

/**
 * Unregister any legacy dynamically-registered content scripts from v2.0/v2.1
 * since `manifest.json` v2.2 declares `injected.js` and `content.js` statically
 * at `document_start` across all frames without async registration latency.
 */
async function cleanupLegacyDynamicScripts() {
  try {
    const registered = await chrome.scripting.getRegisteredContentScripts();
    if (registered && registered.length > 0) {
      const ids = registered.map((s) => s.id);
      await chrome.scripting.unregisterContentScripts({ ids }).catch(() => {});
    }
  } catch (_) {}
}

/**
 * Inject or upgrade `injected.js` (MAIN) and `content.js` (ISOLATED) across ALL frames of an
 * already-open tab (covers tabs that were opened before the extension was installed/reloaded),
 * and trigger an immediate deep scan (Zone.js, jQuery, inline `on*`, Shadow DOM, iframes).
 */
async function injectAndScanTab(tabId, requestSync = true) {
  if (!tabId) return;
  try {
    await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        files: ["injected.js"],
        world: "MAIN",
        injectImmediately: true
      })
      .catch(() => {});

    await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        files: ["content.js"],
        world: "ISOLATED",
        injectImmediately: true
      })
      .catch(() => {});

    if (requestSync) {
      await chrome.tabs
        .sendMessage(tabId, { action: "requestPageEvents", forceScan: true })
        .catch(() => {});
    }
  } catch (_) {}
}

/**
 * Sync and deep-scan all currently open tabs matching any of the given domains.
 */
async function syncMatchingOpenTabs(domains, forceScan = true) {
  if (!domains || domains.length === 0) return;
  try {
    const domainsMap = {};
    domains.forEach((d) => {
      const clean = normalizeDomain(d);
      if (clean) domainsMap[clean] = true;
    });

    const tabs = await chrome.tabs.query({});
    const tasks = [];

    for (const tab of tabs) {
      if (!tab.id || !tab.url || !/^https?:\/\//i.test(tab.url)) continue;
      try {
        const urlObj = new URL(tab.url);
        const matched = findMatchingDomain(urlObj.hostname, domainsMap);
        if (!matched) continue;
        tasks.push(injectAndScanTab(tab.id, forceScan));
      } catch (_) {}
    }

    await Promise.allSettled(tasks);
  } catch (_) {}
}

let bootPromise = null;
function ensureBootInitialized(scanOpenTabs = false) {
  if (!bootPromise) {
    bootPromise = enqueueWrite(() => migrateLegacyStorage())
      .then(async ({ domainsData }) => {
        await cleanupLegacyDynamicScripts();
        if (scanOpenTabs) {
          await syncMatchingOpenTabs(Object.keys(domainsData || {}), true);
        }
      })
      .catch((err) => {
        console.error("[ListenerController] Boot initialization error:", err);
      });
  }
  return bootPromise;
}

ensureBootInitialized(false);

chrome.runtime.onInstalled.addListener(() => {
  bootPromise = null;
  ensureBootInitialized(true);
});

chrome.runtime.onStartup.addListener(() => {
  bootPromise = null;
  ensureBootInitialized(true);
});

// Trigger a final multi-frame sync when a configured tab finishes loading lazy bundles
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  const url = changeInfo.url || (tab && tab.url);
  if (!url || !/^https?:\/\//i.test(url)) return;

  try {
    const { domainsData } = await getState();
    const urlObj = new URL(url);
    const matched = findMatchingDomain(urlObj.hostname, domainsData);
    if (!matched) return;

    chrome.tabs
      .sendMessage(tabId, { action: "requestPageEvents", forceScan: true })
      .catch(() => {});
  } catch (_) {}
});

// Listen for messages from popup.js and content.js
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || !request.action) return false;
  const senderTabUrl = sender && sender.tab && sender.tab.url ? sender.tab.url : "";

  if (request.action === "getFrameConfig") {
    getState()
      .then(({ domainsData, settings }) => {
        const matchedDomain = resolveMatchingDomain(
          request.hostname,
          senderTabUrl,
          domainsData
        );
        if (matchedDomain && domainsData[matchedDomain]) {
          sendResponse({
            status: "ok",
            matched: true,
            domain: matchedDomain,
            listeners: domainsData[matchedDomain].listeners || {},
            settings
          });
        } else {
          sendResponse({
            status: "ok",
            matched: false,
            listeners: {},
            settings
          });
        }
      })
      .catch((err) => sendResponse({ status: "error", message: String(err) }));
    return true;
  }

  if (request.action === "registerDiscoveredEvents") {
    enqueueWrite(() =>
      registerDiscoveredEvents(request.hostname, request.events, senderTabUrl)
    )
      .then((result) => sendResponse({ status: "ok", ...result }))
      .catch((err) => sendResponse({ status: "error", message: String(err) }));
    return true;
  }

  if (request.action === "mutateStorage") {
    enqueueWrite(async () => {
      switch (request.operation) {
        case "addDomain": {
          const res = await addDomain(request.rawDomain);
          if (res.added) {
            await syncMatchingOpenTabs([res.domain], true);
          }
          return res;
        }
        case "removeDomain": {
          const domainsData = await removeDomain(request.domain);
          const tabs = await chrome.tabs.query({}).catch(() => []);
          for (const t of tabs) {
            if (t.id && t.url && /^https?:\/\//i.test(t.url)) {
              chrome.tabs
                .sendMessage(t.id, { action: "requestPageEvents", forceScan: false })
                .catch(() => {});
            }
          }
          return { domainsData };
        }
        case "setDomainExpanded": {
          const domainsData = await setDomainExpanded(request.domain, request.expanded);
          return { domainsData };
        }
        case "setEventListenerState": {
          const domainsData = await setEventListenerState(
            request.domain,
            request.eventName,
            request.isEnabled
          );
          return { domainsData };
        }
        case "setAllListenersForDomain": {
          const domainsData = await setAllListenersForDomain(
            request.domain,
            request.isEnabled
          );
          return { domainsData };
        }
        case "updateSettings": {
          const settings = await updateSettings(request.partialSettings);
          return { settings };
        }
        default:
          return {};
      }
    })
      .then((result) => sendResponse({ status: "ok", ...result }))
      .catch((err) => sendResponse({ status: "error", message: String(err) }));
    return true;
  }

  if (request.action === "updateDomains" || request.action === "syncOpenTabs") {
    getState()
      .then(({ domainsData }) =>
        syncMatchingOpenTabs(Object.keys(domainsData || {}), true)
      )
      .then(() => sendResponse({ status: "ok" }))
      .catch(() => sendResponse({ status: "ok" }));
    return true;
  }

  if (request.action === "rescanDomain") {
    const targetDomain = normalizeDomain(request.domain);
    (targetDomain
      ? syncMatchingOpenTabs([targetDomain], true)
      : getState().then(({ domainsData }) =>
          syncMatchingOpenTabs(Object.keys(domainsData || {}), true)
        )
    )
      .then(() => sendResponse({ status: "ok" }))
      .catch(() => sendResponse({ status: "ok" }));
    return true;
  }

  return false;
});
