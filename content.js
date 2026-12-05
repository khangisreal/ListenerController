/**
 * ListenerController - ISOLATED World Content Script Bridge (v2.2)
 * Declared statically at `document_start` in `manifest.json` (`ISOLATED` world, all frames).
 * Dormant with zero background IPC on unconfigured sites; instant ACK-verified sync on configured sites.
 */
(function () {
  const BRIDGE_VERSION = "2.2.0";
  if (window.__CHEAPTRICK_ISOLATED_VER__ === BRIDGE_VERSION) return;
  window.__CHEAPTRICK_ISOLATED_VER__ = BRIDGE_VERSION;
  window.__CHEAPTRICK_ISOLATED_INITIALIZED__ = true;

  const STORAGE_KEYS = {
    DOMAINS_DATA: "domainsData",
    SETTINGS: "extensionSettings"
  };

  const BRIDGE_EVENTS = {
    CONFIG_TO_MAIN: "__cheaptrick_config_to_main__",
    DISCOVERED_TO_ISOLATED: "__cheaptrick_discovered_to_isolated__",
    ACK_TO_MAIN: "__cheaptrick_ack_to_main__",
    REQUEST_SYNC: "__cheaptrick_request_sync__"
  };

  const FOCUS_VISIBILITY_EVENTS = [
    "blur",
    "focusout",
    "visibilitychange",
    "webkitvisibilitychange",
    "mouseleave",
    "mouseout",
    "pointerleave",
    "pointerout",
    "pagehide",
    "freeze",
    "fullscreenchange",
    "webkitfullscreenchange",
    "mozfullscreenchange",
    "MSFullscreenChange"
  ];

  const DEFAULT_SETTINGS = {
    language: "en",
    theme: "light",
    defaultNewListenerState: true,
    autoDisableFocusEvents: true,
    seedFocusEventsOnAdd: false,
    spoofVisibilityAndFocus: true,
    interceptInlineHandlers: true,
    debugLog: false
  };

  let resolvedParentDomain = null;
  let frameActive = false;

  function normalizeDomain(raw) {
    if (!raw || typeof raw !== "string") return "";
    let trimmed = raw.trim();
    if (!trimmed) return "";
    try {
      const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;
      trimmed = new URL(withProto).hostname || "";
    } catch (_) {
      trimmed = trimmed
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
        .split("/")[0]
        .split("?")[0]
        .split("#")[0]
        .split(":")[0];
    }
    return trimmed
      .trim()
      .toLowerCase()
      .replace(/^www\./, "")
      .replace(/\.+$/, "");
  }

  function findMatchingDomain(hostname, domainsData) {
    if (!hostname || !domainsData) return null;
    const cleanHost = normalizeDomain(hostname);
    if (!cleanHost) return null;
    if (domainsData[cleanHost]) return cleanHost;

    const sorted = Object.keys(domainsData).sort((a, b) => b.length - a.length);
    for (const rawDomain of sorted) {
      const cleanDomain = normalizeDomain(rawDomain);
      if (!cleanDomain) continue;
      if (cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`)) {
        return rawDomain;
      }
    }
    return null;
  }

  function getEffectiveHostname() {
    if (window.location && window.location.hostname) {
      return window.location.hostname;
    }
    if (window.origin && window.origin !== "null") {
      try {
        const originHost = new URL(window.origin).hostname;
        if (originHost) return originHost;
      } catch (_) {}
    }
    if (document.referrer) {
      try {
        const refHost = new URL(document.referrer).hostname;
        if (refHost) return refHost;
      } catch (_) {}
    }
    return resolvedParentDomain || "";
  }

  function parseBridgePayload(detail) {
    if (!detail) return null;
    if (typeof detail === "string") {
      try {
        return JSON.parse(detail);
      } catch (_) {
        return null;
      }
    }
    if (typeof detail === "object") {
      return detail;
    }
    return null;
  }

  function pushConfigToMain(active, listeners, settings) {
    try {
      const payload = JSON.stringify({
        active: Boolean(active),
        listeners: listeners || {},
        settings: settings || DEFAULT_SETTINGS
      });
      window.dispatchEvent(
        new CustomEvent(BRIDGE_EVENTS.CONFIG_TO_MAIN, { detail: payload })
      );
    } catch (_) {}
  }

  function sendAckToMain(events) {
    try {
      const payload = JSON.stringify({ events: events || [] });
      window.dispatchEvent(
        new CustomEvent(BRIDGE_EVENTS.ACK_TO_MAIN, { detail: payload })
      );
    } catch (_) {}
  }

  function requestMainSync(forceScan = true) {
    try {
      const payload = JSON.stringify({ forceScan: Boolean(forceScan) });
      window.dispatchEvent(
        new CustomEvent(BRIDGE_EVENTS.REQUEST_SYNC, { detail: payload })
      );
    } catch (_) {}
  }

  const pendingPersistSet = new Set();
  const confirmedSet = new Set();

  /**
   * Synchronize domain configuration from `chrome.storage.local` to MAIN world `injected.js`.
   * Returns `true` if the current frame/tab matches a configured domain, `false` otherwise.
   */
  async function syncFromStorageToMain() {
    try {
      const data = await chrome.storage.local.get({
        [STORAGE_KEYS.DOMAINS_DATA]: {},
        [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS
      });

      const domainsData = data[STORAGE_KEYS.DOMAINS_DATA] || {};
      const settings = {
        ...DEFAULT_SETTINGS,
        ...(data[STORAGE_KEYS.SETTINGS] || {})
      };

      const configuredKeys = Object.keys(domainsData);
      if (configuredKeys.length === 0) {
        frameActive = false;
        resolvedParentDomain = null;
        pushConfigToMain(false, {}, settings);
        return false;
      }

      const hostname = getEffectiveHostname();
      let matchedDomain = findMatchingDomain(hostname, domainsData);

      if (!matchedDomain && resolvedParentDomain && domainsData[resolvedParentDomain]) {
        matchedDomain = resolvedParentDomain;
      }

      if (matchedDomain && domainsData[matchedDomain]) {
        const becameActive = !frameActive;
        frameActive = true;
        resolvedParentDomain = matchedDomain;
        pushConfigToMain(true, domainsData[matchedDomain].listeners || {}, settings);
        if (becameActive) {
          confirmedSet.clear();
          requestMainSync(true);
        }
        return true;
      }

      // If this is the top-level frame with a normal hostname and it didn't match, skip SW IPC
      if (window === window.top && hostname) {
        frameActive = false;
        resolvedParentDomain = null;
        pushConfigToMain(false, {}, settings);
        return false;
      }

      // Subframe / about:blank fallback: ask background SW to check `sender.tab.url`
      try {
        const bgConfig = await chrome.runtime.sendMessage({
          action: "getFrameConfig",
          hostname
        });
        if (bgConfig && bgConfig.status === "ok") {
          if (bgConfig.matched && bgConfig.domain) {
            const becameActive = !frameActive;
            frameActive = true;
            resolvedParentDomain = bgConfig.domain;
            pushConfigToMain(
              true,
              bgConfig.listeners || {},
              bgConfig.settings || settings
            );
            if (becameActive) {
              confirmedSet.clear();
              requestMainSync(true);
            }
            return true;
          }
          frameActive = false;
          resolvedParentDomain = null;
          pushConfigToMain(false, {}, bgConfig.settings || settings);
          return false;
        }
      } catch (_) {}

      return frameActive;
    } catch (_) {
      return false;
    }
  }

  // =========================================================================
  // Reliable Event Persistence Queue with Verification + Retry + Fallback
  // =========================================================================
  let persistChain = Promise.resolve();
  let retryPersistTimer = null;
  let persistRetryAttempt = 0;
  const PERSIST_RETRY_DELAYS = [300, 900, 2200];

  function schedulePersistRetry() {
    if (retryPersistTimer || pendingPersistSet.size === 0) return;
    if (persistRetryAttempt >= PERSIST_RETRY_DELAYS.length) return;
    const delay = PERSIST_RETRY_DELAYS[persistRetryAttempt++];
    retryPersistTimer = setTimeout(() => {
      retryPersistTimer = null;
      if (pendingPersistSet.size > 0) {
        flushPersistQueue();
      }
    }, delay);
  }

  async function persistViaStorageFallback(hostname, events) {
    const data = await chrome.storage.local.get({
      [STORAGE_KEYS.DOMAINS_DATA]: {},
      [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS
    });
    const domainsData = data[STORAGE_KEYS.DOMAINS_DATA] || {};
    const settings = {
      ...DEFAULT_SETTINGS,
      ...(data[STORAGE_KEYS.SETTINGS] || {})
    };

    const matched =
      findMatchingDomain(hostname, domainsData) ||
      (resolvedParentDomain && domainsData[resolvedParentDomain]
        ? resolvedParentDomain
        : null);

    if (!matched || !domainsData[matched]) {
      return { ok: false, unmatched: Boolean(window === window.top && hostname) };
    }

    frameActive = true;
    resolvedParentDomain = matched;
    const entry = domainsData[matched];
    if (!entry.listeners) entry.listeners = {};
    let changed = false;

    for (const rawName of events) {
      const name = String(rawName || "").trim();
      if (!name || name.startsWith("__cheaptrick_") || name.startsWith("__zone_symbol__")) {
        continue;
      }
      if (typeof entry.listeners[name] !== "boolean") {
        entry.listeners[name] =
          settings.autoDisableFocusEvents && FOCUS_VISIBILITY_EVENTS.includes(name)
            ? false
            : Boolean(settings.defaultNewListenerState);
        changed = true;
      }
    }

    if (changed) {
      await chrome.storage.local.set({
        [STORAGE_KEYS.DOMAINS_DATA]: domainsData
      });
    }
    pushConfigToMain(true, entry.listeners, settings);
    return { ok: true };
  }

  function flushPersistQueue() {
    persistChain = persistChain
      .then(async () => {
        if (pendingPersistSet.size === 0) return;

        const eventsBatch = Array.from(pendingPersistSet);
        const hostname = getEffectiveHostname();

        let persistedOk = false;
        let domainUnmatched = false;

        try {
          const response = await chrome.runtime.sendMessage({
            action: "registerDiscoveredEvents",
            hostname,
            events: eventsBatch
          });

          if (response && response.status === "ok") {
            if (response.matched && response.domainConfig) {
              frameActive = true;
              resolvedParentDomain = response.domain || resolvedParentDomain;
              pushConfigToMain(
                true,
                response.domainConfig.listeners,
                response.settings
              );
              persistedOk = true;
            } else if (response.matched === false) {
              frameActive = false;
              domainUnmatched = true;
              pushConfigToMain(false, {}, response.settings || DEFAULT_SETTINGS);
            }
          }
        } catch (_) {}

        if (!persistedOk && !domainUnmatched) {
          try {
            const fallbackRes = await persistViaStorageFallback(hostname, eventsBatch);
            if (fallbackRes.ok) {
              persistedOk = true;
            } else if (fallbackRes.unmatched) {
              frameActive = false;
              domainUnmatched = true;
            }
          } catch (_) {}
        }

        if (persistedOk || domainUnmatched) {
          for (const evt of eventsBatch) {
            pendingPersistSet.delete(evt);
            confirmedSet.add(evt);
          }
          persistRetryAttempt = 0;
          sendAckToMain(Array.from(confirmedSet));
        } else {
          schedulePersistRetry();
        }
      })
      .catch(() => {});
  }

  function enqueueDiscoveredEvents(events) {
    if (!Array.isArray(events) || events.length === 0) return;
    let added = false;

    for (let i = 0; i < events.length; i++) {
      const name = typeof events[i] === "string" ? events[i].trim() : "";
      if (!name || name.startsWith("__cheaptrick_") || name.startsWith("__zone_symbol__")) {
        continue;
      }
      if (!confirmedSet.has(name)) {
        pendingPersistSet.add(name);
        added = true;
      }
    }

    if (added) {
      flushPersistQueue();
    } else if (confirmedSet.size > 0) {
      sendAckToMain(Array.from(confirmedSet));
    }
  }

  // 1. Listen for discovered event listeners from MAIN world `injected.js`
  window.addEventListener(BRIDGE_EVENTS.DISCOVERED_TO_ISOLATED, (e) => {
    const payload = parseBridgePayload(e && e.detail);
    if (payload && Array.isArray(payload.events)) {
      enqueueDiscoveredEvents(payload.events);
    }
  });

  // 2. Listen for live storage changes (domain added/deleted, checkboxes toggled, settings changed)
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local") {
      if (changes[STORAGE_KEYS.DOMAINS_DATA]) {
        confirmedSet.clear();
      }
      if (changes[STORAGE_KEYS.DOMAINS_DATA] || changes[STORAGE_KEYS.SETTINGS]) {
        syncFromStorageToMain();
      }
    }
  });

  // 3. Respond to explicit sync / rescan requests from popup or background
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request && request.action === "requestPageEvents") {
      confirmedSet.clear();
      syncFromStorageToMain().then((isMatched) => {
        if (isMatched) {
          requestMainSync(request.forceScan !== false);
        }
      });
      sendResponse({ status: "ok" });
    }
    return false;
  });

  // 4. Re-sync on BFcache restore (`pageshow`) and tab focus
  window.addEventListener(
    "pageshow",
    (e) => {
      if (e && e.persisted) {
        confirmedSet.clear();
        syncFromStorageToMain().then((isMatched) => {
          if (isMatched) requestMainSync(true);
        });
      }
    },
    true
  );

  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "visible" && pendingPersistSet.size > 0) {
        flushPersistQueue();
      }
    },
    true
  );

  // 5. Initial sync at document_start + request all frame-0 discovered events if matched
  syncFromStorageToMain().then((isMatched) => {
    if (isMatched) {
      requestMainSync(true);
    }
  });
})();
