/**
 * ListenerController - MAIN World Event Listener Discovery & Interceptor Engine (v2.2)
 * Declared statically at `document_start` in `manifest.json` (`MAIN` world, all frames).
 *
 * Architecture:
 *  1. NativeVault              - Captures pristine browser APIs at frame 0 before any page script or Zone.js
 *  2. ConfigStateModule        - Dormant-by-default on unconfigured domains; instant active cache on configured ones
 *  3. DiscoveryModule          - Cumulative event tracker with JSON-string CustomEvent bridge + ACK/retry loop
 *  4. InterceptorModule        - Hooks EventTarget.prototype + own addEventListener overrides + Zone.js symbols
 *  5. RetroactiveScannerModule - Extracts pre-existing Zone.js (`__zone_symbol__*`) & jQuery listeners on live tabs
 *  6. InlineHandlerModule      - Hooks 60+ native `on*` descriptors, setAttribute, Shadow DOM & MutationObserver
 *  7. SpoofModule              - Prototype-level visibilityState, hidden, hasFocus & fullscreenElement spoofing
 *  8. IframeModule             - Synchronously patches same-origin dynamic `<iframe>` realms on frame 0
 *  9. BridgeModule             - Synchronizes config, ACKs, and deep rescans with `content.js`
 */
(function () {
  const ENGINE_VERSION = "2.2.0";
  if (window.__CHEAPTRICK_MAIN_VER__ === ENGINE_VERSION) {
    if (typeof window.__cheaptrick_trigger_scan__ === "function") {
      try {
        window.__cheaptrick_trigger_scan__();
      } catch (_) {}
    }
    return;
  }
  window.__CHEAPTRICK_MAIN_VER__ = ENGINE_VERSION;
  window.__CHEAPTRICK_MAIN_INITIALIZED__ = true;

  const BRIDGE_EVENTS = {
    CONFIG_TO_MAIN: "__cheaptrick_config_to_main__",
    DISCOVERED_TO_ISOLATED: "__cheaptrick_discovered_to_isolated__",
    ACK_TO_MAIN: "__cheaptrick_ack_to_main__",
    REQUEST_SYNC: "__cheaptrick_request_sync__"
  };

  const LOCAL_CACHE_KEY = "__cheaptrick_domain_cache_v2__";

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

  // =========================================================================
  // 1. NativeVault - Preserve pristine browser references at microsecond 0
  // =========================================================================
  const nativeTargetAdd =
    (EventTarget.prototype.__zone_symbol__addEventListener ||
      EventTarget.prototype.addEventListener);
  const nativeTargetRemove =
    (EventTarget.prototype.__zone_symbol__removeEventListener ||
      EventTarget.prototype.removeEventListener);
  const nativeDispatchEvent = EventTarget.prototype.dispatchEvent;
  const NativeCustomEvent = window.CustomEvent;
  const nativeSetTimeout =
    (window.__zone_symbol__setTimeout
      ? window.__zone_symbol__setTimeout.bind(window)
      : window.setTimeout.bind(window));
  const nativeClearTimeout =
    (window.__zone_symbol__clearTimeout
      ? window.__zone_symbol__clearTimeout.bind(window)
      : window.clearTimeout.bind(window));
  const NativeMutationObserver =
    window.__zone_symbol__MutationObserver || window.MutationObserver;
  const nativeDefineProperty = Object.defineProperty;
  const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const nativeGetOwnPropertyNames = Object.getOwnPropertyNames;
  const nativeGetPrototypeOf = Object.getPrototypeOf;
  const nativeJSONStringify = JSON.stringify;
  const nativeJSONParse = JSON.parse;
  const nativeReflectApply = Reflect.apply;
  const nativeFnToString = Function.prototype.toString;

  const nativeToStringMap = new WeakMap();

  function markAsNative(fn, nativeName) {
    if (typeof fn === "function") {
      nativeToStringMap.set(fn, `function ${nativeName}() { [native code] }`);
    }
    return fn;
  }

  try {
    if (!Function.prototype.toString.__cheaptrick_wrapped__) {
      const wrappedToString = function toString() {
        if (nativeToStringMap.has(this)) {
          return nativeToStringMap.get(this);
        }
        return nativeReflectApply(nativeFnToString, this, arguments);
      };
      wrappedToString.__cheaptrick_wrapped__ = true;
      markAsNative(wrappedToString, "toString");
      nativeDefineProperty(Function.prototype, "toString", {
        configurable: true,
        writable: true,
        enumerable: false,
        value: wrappedToString
      });
    }
  } catch (_) {}

  function parseBridgePayload(detail) {
    if (!detail) return null;
    if (typeof detail === "string") {
      try {
        return nativeJSONParse(detail);
      } catch (_) {
        return null;
      }
    }
    if (typeof detail === "object") {
      return detail;
    }
    return null;
  }

  // =========================================================================
  // 2. ConfigStateModule - Dormant on unconfigured sites, active on configured
  // =========================================================================
  const ConfigStateModule = (function () {
    const state = {
      active: false, // Stays false (zero side effects) unless domain is configured
      listeners: {}, // { [eventName]: boolean } -> true = ON (enabled), false = OFF (blocked)
      settings: {
        defaultNewListenerState: true,
        autoDisableFocusEvents: true,
        spoofVisibilityAndFocus: true,
        interceptInlineHandlers: true,
        debugLog: false
      }
    };

    const activationCallbacks = [];
    function onActivated(cb) {
      if (typeof cb === "function") activationCallbacks.push(cb);
    }

    function loadInitialCache() {
      try {
        const raw = window.localStorage.getItem(LOCAL_CACHE_KEY);
        if (raw) {
          const parsed = nativeJSONParse(raw);
          if (parsed && typeof parsed === "object" && parsed.active === true) {
            state.active = true;
            if (parsed.listeners && typeof parsed.listeners === "object") {
              state.listeners = { ...parsed.listeners };
            }
            if (parsed.settings && typeof parsed.settings === "object") {
              state.settings = { ...state.settings, ...parsed.settings };
            }
          }
        }
      } catch (_) {}
    }

    function saveCache() {
      try {
        if (!state.active) {
          window.localStorage.removeItem(LOCAL_CACHE_KEY);
          return;
        }
        window.localStorage.setItem(
          LOCAL_CACHE_KEY,
          nativeJSONStringify({
            active: true,
            listeners: state.listeners,
            settings: state.settings
          })
        );
      } catch (_) {}
    }

    function computeDefaultState(eventName) {
      if (
        state.settings.autoDisableFocusEvents &&
        FOCUS_VISIBILITY_EVENTS.includes(eventName)
      ) {
        return false;
      }
      return Boolean(state.settings.defaultNewListenerState);
    }

    function applyConfig(payload, discoveredNames = []) {
      if (!payload || typeof payload !== "object") return;

      if (payload.active === false) {
        state.active = false;
        state.listeners = {};
        if (payload.settings && typeof payload.settings === "object") {
          state.settings = { ...state.settings, ...payload.settings };
        }
        saveCache();
        return;
      }

      const wasActive = state.active;
      state.active = true;

      if (payload.settings && typeof payload.settings === "object") {
        state.settings = { ...state.settings, ...payload.settings };
      }

      const nextListeners = {};
      // Seed defaults for all events already discovered in this frame
      for (let i = 0; i < discoveredNames.length; i++) {
        const evt = discoveredNames[i];
        nextListeners[evt] =
          typeof state.listeners[evt] === "boolean"
            ? state.listeners[evt]
            : computeDefaultState(evt);
      }

      // Apply authoritative user choices from chrome.storage
      if (payload.listeners && typeof payload.listeners === "object") {
        for (const [evt, val] of Object.entries(payload.listeners)) {
          if (typeof val === "boolean") {
            nextListeners[evt] = val;
          }
        }
      }

      state.listeners = nextListeners;
      saveCache();

      if (!wasActive) {
        for (let i = 0; i < activationCallbacks.length; i++) {
          try {
            activationCallbacks[i]();
          } catch (_) {}
        }
      }
    }

    function isDomainActive() {
      return state.active === true;
    }

    function isEventEnabled(eventName) {
      if (!isDomainActive()) return true;
      if (typeof state.listeners[eventName] === "boolean") {
        return state.listeners[eventName];
      }
      return computeDefaultState(eventName);
    }

    function ensureInitialEventState(eventName) {
      if (typeof state.listeners[eventName] !== "boolean") {
        state.listeners[eventName] = computeDefaultState(eventName);
      }
    }

    function log(...args) {
      if (isDomainActive() && state.settings.debugLog) {
        console.log("[ListenerController]", ...args);
      }
    }

    loadInitialCache();

    return {
      state,
      onActivated,
      applyConfig,
      isDomainActive,
      isEventEnabled,
      ensureInitialEventState,
      log
    };
  })();

  // =========================================================================
  // 3. DiscoveryModule - Cumulative Full-Set Sync + ACK/Retry Guarantee
  // =========================================================================
  const DiscoveryModule = (function () {
    const discoveredSet = new Set();
    const ackedSet = new Set();
    const RETRY_DELAYS = [70, 250, 750, 1800, 4000];
    let flushTimer = null;
    let retryTimer = null;
    let retryStep = 0;
    const newEventSubscribers = [];

    function onNewEvent(fn) {
      if (typeof fn === "function") {
        newEventSubscribers.push(fn);
      }
    }

    function isValidEventName(type) {
      if (!type || typeof type !== "string") return false;
      const trimmed = type.trim();
      if (!trimmed || trimmed.length > 120) return false;
      if (trimmed.startsWith("__cheaptrick_")) return false;
      if (trimmed.startsWith("__zone_symbol__")) return false;
      return true;
    }

    function hasUnackedEvents() {
      for (const evt of discoveredSet) {
        if (!ackedSet.has(evt)) return true;
      }
      return false;
    }

    function scheduleRetryIfNeeded() {
      if (retryTimer) {
        nativeClearTimeout(retryTimer);
        retryTimer = null;
      }
      if (!ConfigStateModule.isDomainActive() || !hasUnackedEvents()) {
        retryStep = 0;
        return;
      }
      if (retryStep >= RETRY_DELAYS.length) return;
      const delay = RETRY_DELAYS[retryStep++];
      retryTimer = nativeSetTimeout(() => {
        retryTimer = null;
        if (ConfigStateModule.isDomainActive() && hasUnackedEvents()) {
          dispatchDiscoveredSnapshot();
        }
      }, delay);
    }

    function dispatchDiscoveredSnapshot(forceEvenIfInactive = false) {
      if (flushTimer) {
        nativeClearTimeout(flushTimer);
        flushTimer = null;
      }
      if (discoveredSet.size === 0) return;
      if (!forceEvenIfInactive && !ConfigStateModule.isDomainActive()) return;

      const allEvents = Array.from(discoveredSet);
      try {
        const jsonPayload = nativeJSONStringify({ events: allEvents });
        const customEvt = new NativeCustomEvent(
          BRIDGE_EVENTS.DISCOVERED_TO_ISOLATED,
          { detail: jsonPayload }
        );
        nativeReflectApply(nativeDispatchEvent, window, [customEvt]);
      } catch (_) {}

      scheduleRetryIfNeeded();
    }

    function scheduleFlush(delayMs = 50) {
      if (!ConfigStateModule.isDomainActive()) return;
      if (flushTimer) return;
      flushTimer = nativeSetTimeout(() => {
        flushTimer = null;
        dispatchDiscoveredSnapshot();
      }, delayMs);
    }

    function recordEvent(type) {
      if (!isValidEventName(type)) return;
      const cleanType = type.trim();

      ConfigStateModule.ensureInitialEventState(cleanType);

      if (!discoveredSet.has(cleanType)) {
        discoveredSet.add(cleanType);
        for (let i = 0; i < newEventSubscribers.length; i++) {
          try {
            newEventSubscribers[i](cleanType);
          } catch (_) {}
        }
        retryStep = 0;
        scheduleFlush(50);
      } else if (!ackedSet.has(cleanType)) {
        scheduleFlush(120);
      }
    }

    function handleAck(events) {
      if (!Array.isArray(events)) return;
      for (let i = 0; i < events.length; i++) {
        const name = events[i];
        if (typeof name === "string" && name) {
          ackedSet.add(name);
        }
      }
      if (!hasUnackedEvents() && retryTimer) {
        nativeClearTimeout(retryTimer);
        retryTimer = null;
        retryStep = 0;
      }
    }

    function resendAllDiscovered(forceEvenIfInactive = false) {
      if (discoveredSet.size === 0) return;
      ackedSet.clear();
      retryStep = 0;
      dispatchDiscoveredSnapshot(forceEvenIfInactive);
    }

    function getDiscoveredList() {
      return Array.from(discoveredSet);
    }

    // As soon as domain transitions from passive -> active, flush everything recorded since 0ms
    ConfigStateModule.onActivated(() => {
      resendAllDiscovered(true);
    });

    return {
      onNewEvent,
      isValidEventName,
      recordEvent,
      handleAck,
      resendAllDiscovered,
      getDiscoveredList
    };
  })();

  // =========================================================================
  // 4. InterceptorModule - EventTarget, Own-Prop Overrides, Zone.js & Realms
  // =========================================================================
  const InterceptorModule = (function () {
    const shieldedEvents = new Set();
    const shieldTargets = new Set();
    const shieldTargetAddFn = new WeakMap();
    const targetRegistry = new WeakMap();
    const wrappedListenersSet = new WeakSet();
    const hookedAddFns = new WeakSet();
    const patchedRealms = new WeakSet();

    function getCaptureFlag(options) {
      if (typeof options === "boolean") return options;
      if (options && typeof options === "object") return Boolean(options.capture);
      return false;
    }

    function getWrapperMap(target, type, capture) {
      let typeMap = targetRegistry.get(target);
      if (!typeMap) {
        typeMap = new Map();
        targetRegistry.set(target, typeMap);
      }
      const key = `${type}::${capture ? "1" : "0"}`;
      let listenerMap = typeMap.get(key);
      if (!listenerMap) {
        listenerMap = new WeakMap();
        typeMap.set(key, listenerMap);
      }
      return listenerMap;
    }

    const shieldHandlersByEvent = new Map();

    function createShieldHandler(eventName) {
      return function (e) {
        if (!ConfigStateModule.isEventEnabled(eventName)) {
          ConfigStateModule.log(`Blocked event (capture shield): ${eventName}`);
          if (e && typeof e.stopImmediatePropagation === "function") {
            e.stopImmediatePropagation();
            e.stopPropagation();
          }
        }
      };
    }

    function attachShieldToTarget(target, eventName, realmAddFn) {
      if (!target) return;
      let handler = shieldHandlersByEvent.get(eventName);
      if (!handler) {
        handler = createShieldHandler(eventName);
        shieldHandlersByEvent.set(eventName, handler);
      }
      const addFn = realmAddFn || shieldTargetAddFn.get(target) || nativeTargetAdd;
      try {
        nativeReflectApply(addFn, target, [eventName, handler, true]);
      } catch (_) {}
    }

    function registerShieldTarget(target, realmAddFn) {
      if (!target) return;
      if (realmAddFn) shieldTargetAddFn.set(target, realmAddFn);
      if (shieldTargets.has(target)) return;
      shieldTargets.add(target);
      for (const evt of shieldedEvents) {
        attachShieldToTarget(target, evt, realmAddFn);
      }
    }

    function rearmTargetShields(target, realmAddFn) {
      if (!target) return;
      if (realmAddFn) shieldTargetAddFn.set(target, realmAddFn);
      shieldTargets.add(target);
      for (const evt of shieldedEvents) {
        attachShieldToTarget(target, evt, realmAddFn);
      }
    }

    function ensureCaptureShield(eventName) {
      if (!eventName || shieldedEvents.has(eventName)) return;
      shieldedEvents.add(eventName);
      for (const target of shieldTargets) {
        attachShieldToTarget(target, eventName);
      }
    }

    function createWrappedListener(eventName, listener) {
      const wrapped = function (event) {
        if (!ConfigStateModule.isEventEnabled(eventName)) {
          ConfigStateModule.log(`Blocked listener execution for: ${eventName}`);
          if (event && typeof event.stopImmediatePropagation === "function") {
            event.stopImmediatePropagation();
            event.stopPropagation();
          }
          return undefined;
        }
        if (typeof listener === "function") {
          return nativeReflectApply(listener, this, arguments);
        }
        if (listener && typeof listener.handleEvent === "function") {
          return nativeReflectApply(listener.handleEvent, listener, [event]);
        }
        return undefined;
      };
      wrappedListenersSet.add(wrapped);
      return wrapped;
    }

    function makeAddEventListenerHook(origAdd, methodName = "addEventListener") {
      if (hookedAddFns.has(origAdd)) return origAdd;

      const hookedAdd = function addEventListener(type, listener, options) {
        const rawType = typeof type === "string" ? type : String(type ?? "");

        if (rawType.startsWith("__cheaptrick_")) {
          return nativeReflectApply(origAdd, this, arguments);
        }

        const trimmedType = rawType.trim();
        if (DiscoveryModule.isValidEventName(trimmedType)) {
          DiscoveryModule.recordEvent(trimmedType);
        }

        // Prevent double-wrapping if chained across own-property + prototype hooks or Zone symbols
        if (
          !listener ||
          wrappedListenersSet.has(listener) ||
          (typeof listener !== "function" && typeof listener.handleEvent !== "function") ||
          !this ||
          (typeof this !== "object" && typeof this !== "function")
        ) {
          return nativeReflectApply(origAdd, this, arguments);
        }

        const eventKey = trimmedType || rawType;
        const capture = getCaptureFlag(options);
        const listenerMap = getWrapperMap(this, eventKey, capture);
        let wrapped = listenerMap.get(listener);
        if (!wrapped) {
          wrapped = createWrappedListener(eventKey, listener);
          listenerMap.set(listener, wrapped);
        }

        return nativeReflectApply(origAdd, this, [type, wrapped, options]);
      };

      markAsNative(hookedAdd, methodName);
      hookedAddFns.add(hookedAdd);
      return hookedAdd;
    }

    function makeRemoveEventListenerHook(origRemove, methodName = "removeEventListener") {
      if (hookedAddFns.has(origRemove)) return origRemove;

      const hookedRemove = function removeEventListener(type, listener, options) {
        const rawType = typeof type === "string" ? type : String(type ?? "");
        if (
          !listener ||
          (typeof listener !== "function" && typeof listener.handleEvent !== "function") ||
          !this ||
          (typeof this !== "object" && typeof this !== "function")
        ) {
          return nativeReflectApply(origRemove, this, arguments);
        }

        const eventKey = rawType.trim() || rawType;
        const capture = getCaptureFlag(options);
        const listenerMap = getWrapperMap(this, eventKey, capture);
        const wrapped = listenerMap.get(listener);

        if (wrapped) {
          return nativeReflectApply(origRemove, this, [type, wrapped, options]);
        }
        return nativeReflectApply(origRemove, this, arguments);
      };

      markAsNative(hookedRemove, methodName);
      hookedAddFns.add(hookedRemove);
      return hookedRemove;
    }

    /**
     * Hook own `addEventListener` / `removeEventListener` AND `__zone_symbol__addEventListener`
     * on a target holder if defined directly on that holder (prevents shadowing of EventTarget.prototype).
     */
    function hookOwnAddRemoveOnHolder(holder, zonePrefix = "__zone_symbol__") {
      if (!holder) return;
      const pairs = [
        ["addEventListener", "removeEventListener"],
        [`${zonePrefix}addEventListener`, `${zonePrefix}removeEventListener`]
      ];

      for (let i = 0; i < pairs.length; i++) {
        const [addKey, remKey] = pairs[i];
        try {
          const addDesc = nativeGetOwnPropertyDescriptor(holder, addKey);
          if (
            addDesc &&
            addDesc.configurable !== false &&
            typeof addDesc.value === "function" &&
            !hookedAddFns.has(addDesc.value)
          ) {
            const hookedAdd = makeAddEventListenerHook(addDesc.value, "addEventListener");
            nativeDefineProperty(holder, addKey, {
              configurable: true,
              writable: true,
              enumerable: Boolean(addDesc.enumerable),
              value: hookedAdd
            });
          }
        } catch (_) {}

        try {
          const remDesc = nativeGetOwnPropertyDescriptor(holder, remKey);
          if (
            remDesc &&
            remDesc.configurable !== false &&
            typeof remDesc.value === "function" &&
            !hookedAddFns.has(remDesc.value)
          ) {
            const hookedRem = makeRemoveEventListenerHook(
              remDesc.value,
              "removeEventListener"
            );
            nativeDefineProperty(holder, remKey, {
              configurable: true,
              writable: true,
              enumerable: Boolean(remDesc.enumerable),
              value: hookedRem
            });
          }
        } catch (_) {}
      }
    }

    function patchMediaQueryList(win) {
      try {
        const MQL = win.MediaQueryList;
        if (!MQL || !MQL.prototype) return;
        const origAddListener = MQL.prototype.addListener;
        const origRemoveListener = MQL.prototype.removeListener;
        if (typeof origAddListener !== "function" || hookedAddFns.has(origAddListener)) {
          return;
        }

        const hookedMqlAdd = markAsNative(function addListener(listener) {
          if (typeof listener === "function") {
            DiscoveryModule.recordEvent("change");
            if (wrappedListenersSet.has(listener)) {
              return nativeReflectApply(origAddListener, this, [listener]);
            }
            const listenerMap = getWrapperMap(this, "change", false);
            let wrapped = listenerMap.get(listener);
            if (!wrapped) {
              wrapped = createWrappedListener("change", listener);
              listenerMap.set(listener, wrapped);
            }
            return nativeReflectApply(origAddListener, this, [wrapped]);
          }
          return nativeReflectApply(origAddListener, this, arguments);
        }, "addListener");
        hookedAddFns.add(hookedMqlAdd);

        const hookedMqlRemove = markAsNative(function removeListener(listener) {
          if (typeof listener === "function") {
            const listenerMap = getWrapperMap(this, "change", false);
            const wrapped = listenerMap.get(listener);
            if (wrapped) {
              return nativeReflectApply(origRemoveListener, this, [wrapped]);
            }
          }
          return nativeReflectApply(origRemoveListener, this, arguments);
        }, "removeListener");
        hookedAddFns.add(hookedMqlRemove);

        nativeDefineProperty(MQL.prototype, "addListener", {
          configurable: true,
          writable: true,
          enumerable: true,
          value: hookedMqlAdd
        });
        if (typeof origRemoveListener === "function") {
          nativeDefineProperty(MQL.prototype, "removeListener", {
            configurable: true,
            writable: true,
            enumerable: true,
            value: hookedMqlRemove
          });
        }
      } catch (_) {}
    }

    function patchDocumentOpen(win, realmAddFn, onDocReset) {
      try {
        const DocProto = win.Document && win.Document.prototype;
        if (!DocProto || typeof DocProto.open !== "function") return;
        const origOpen = DocProto.open;
        if (hookedAddFns.has(origOpen)) return;

        const hookedOpen = markAsNative(function open() {
          const res = nativeReflectApply(origOpen, this, arguments);
          try {
            rearmTargetShields(win, realmAddFn);
            rearmTargetShields(this, realmAddFn);
            if (typeof onDocReset === "function") {
              onDocReset(this);
            }
          } catch (_) {}
          return res;
        }, "open");
        hookedAddFns.add(hookedOpen);

        nativeDefineProperty(DocProto, "open", {
          configurable: true,
          writable: true,
          enumerable: true,
          value: hookedOpen
        });
      } catch (_) {}
    }

    function refreshOwnAddListenersInRealm(win) {
      if (!win) return;
      const zonePrefix =
        typeof win.__Zone_symbol_prefix__ === "string"
          ? win.__Zone_symbol_prefix__
          : "__zone_symbol__";

      const holders = [
        win.EventTarget && win.EventTarget.prototype,
        win.Window && win.Window.prototype,
        win.Document && win.Document.prototype,
        win.HTMLDocument && win.HTMLDocument.prototype,
        win.Node && win.Node.prototype,
        win.Element && win.Element.prototype,
        win.HTMLElement && win.HTMLElement.prototype,
        win.SVGElement && win.SVGElement.prototype,
        win.ShadowRoot && win.ShadowRoot.prototype,
        win,
        win.document
      ];

      for (let i = 0; i < holders.length; i++) {
        if (holders[i]) {
          hookOwnAddRemoveOnHolder(holders[i], zonePrefix);
        }
      }
    }

    function patchEventTargetRealm(win, onDocReset) {
      if (!win) return false;
      if (patchedRealms.has(win)) {
        refreshOwnAddListenersInRealm(win);
        return false;
      }

      try {
        const ET = win.EventTarget;
        if (!ET || !ET.prototype) return false;
        patchedRealms.add(win);

        const rawRealmAdd =
          ET.prototype.__zone_symbol__addEventListener ||
          ET.prototype.addEventListener;
        if (typeof rawRealmAdd !== "function") return false;

        registerShieldTarget(win, rawRealmAdd);
        if (win.document) {
          registerShieldTarget(win.document, rawRealmAdd);
        }

        refreshOwnAddListenersInRealm(win);
        patchMediaQueryList(win);
        patchDocumentOpen(win, rawRealmAdd, onDocReset);
        return true;
      } catch (_) {
        return false;
      }
    }

    function init(onDocReset) {
      DiscoveryModule.onNewEvent(ensureCaptureShield);
      FOCUS_VISIBILITY_EVENTS.forEach(ensureCaptureShield);
      patchEventTargetRealm(window, onDocReset);
    }

    return {
      init,
      ensureCaptureShield,
      registerShieldTarget,
      patchEventTargetRealm,
      refreshOwnAddListenersInRealm
    };
  })();

  // =========================================================================
  // 5. RetroactiveScannerModule - Zone.js (Angular / Azota) & jQuery Extraction
  // =========================================================================
  const RetroactiveScannerModule = (function () {
    const wrappedZoneTasks = new WeakSet();

    function wrapExistingZoneTask(task, eventName) {
      if (!task || typeof task !== "object" || wrappedZoneTasks.has(task)) return;
      wrappedZoneTasks.add(task);

      if (typeof task.invoke === "function") {
        const origInvoke = task.invoke;
        task.invoke = function () {
          if (!ConfigStateModule.isEventEnabled(eventName)) {
            ConfigStateModule.log(`Blocked pre-existing Zone task: ${eventName}`);
            const evtArg = arguments[0] && arguments[0].event ? arguments[0].event : null;
            if (evtArg && typeof evtArg.stopImmediatePropagation === "function") {
              evtArg.stopImmediatePropagation();
              evtArg.stopPropagation();
            }
            return undefined;
          }
          return nativeReflectApply(origInvoke, this, arguments);
        };
      }
    }

    function extractEventFromZoneKey(prop, prefix, firstTask) {
      if (firstTask && typeof firstTask === "object") {
        if (typeof firstTask.eventName === "string" && firstTask.eventName) {
          return firstTask.eventName;
        }
        if (typeof firstTask.source === "string") {
          const marker = ".addEventListener:";
          const idx = firstTask.source.indexOf(marker);
          if (idx !== -1) {
            const parsed = firstTask.source.slice(idx + marker.length);
            if (parsed) return parsed;
          }
        }
      }

      const rest = prop.slice(prefix.length);
      if (rest.endsWith("false") && rest.length > 5) {
        return rest.slice(0, -5);
      }
      if (rest.endsWith("true") && rest.length > 4) {
        return rest.slice(0, -4);
      }
      return "";
    }

    function scanTargetForFrameworkListeners(target, win = window) {
      if (!target || (typeof target !== "object" && typeof target !== "function")) {
        return;
      }

      // 1. Angular / Zone.js `__zone_symbol__*` active eventTask lists & ON_PROPERTY handlers
      const zonePrefix =
        win && typeof win.__Zone_symbol_prefix__ === "string"
          ? win.__Zone_symbol_prefix__
          : "__zone_symbol__";
      const onPropPrefix = `${zonePrefix}ON_PROPERTY`;

      try {
        const ownNames = nativeGetOwnPropertyNames(target);
        for (let i = 0; i < ownNames.length; i++) {
          const prop = ownNames[i];
          if (!prop.startsWith(zonePrefix)) continue;

          if (prop.startsWith(onPropPrefix) && prop.length > onPropPrefix.length) {
            try {
              const val = target[prop];
              if (val) {
                DiscoveryModule.recordEvent(prop.slice(onPropPrefix.length));
              }
            } catch (_) {}
            continue;
          }

          if (prop.endsWith("false") || prop.endsWith("true")) {
            try {
              const tasks = target[prop];
              if (Array.isArray(tasks) && tasks.length > 0) {
                const first = tasks[0];
                if (
                  first &&
                  typeof first === "object" &&
                  (first.type === "eventTask" ||
                    typeof first.callback === "function" ||
                    typeof first.invoke === "function")
                ) {
                  const evtName = extractEventFromZoneKey(prop, zonePrefix, first);
                  if (evtName) {
                    DiscoveryModule.recordEvent(evtName);
                    for (let k = 0; k < tasks.length; k++) {
                      wrapExistingZoneTask(tasks[k], evtName);
                    }
                  }
                }
              }
            } catch (_) {}
          }
        }
      } catch (_) {}

      // 2. jQuery internal event registry (`jQuery._data(target, "events")`)
      try {
        const jq = win && (win.jQuery || win.$);
        if (jq && typeof jq._data === "function") {
          const eventsMap = jq._data(target, "events");
          if (eventsMap && typeof eventsMap === "object") {
            const evtKeys = Object.keys(eventsMap);
            for (let i = 0; i < evtKeys.length; i++) {
              if (Array.isArray(eventsMap[evtKeys[i]]) && eventsMap[evtKeys[i]].length > 0) {
                DiscoveryModule.recordEvent(evtKeys[i]);
              }
            }
          }
        }
      } catch (_) {}
    }

    return {
      scanTargetForFrameworkListeners
    };
  })();

  // =========================================================================
  // 6. InlineHandlerModule - Dynamic 60+ Prototype `on*` Hooks + DOM/Shadow Scanner
  // =========================================================================
  const InlineHandlerModule = (function () {
    const handlerStorage = new WeakMap();
    const hookedHolders = new WeakSet();
    const observedRoots = new WeakSet();
    const knownElementOnProps = new Set();

    const PROTOTYPE_CONSTRUCTOR_NAMES = [
      "Window",
      "Document",
      "HTMLDocument",
      "XMLDocument",
      "DocumentFragment",
      "ShadowRoot",
      "Node",
      "Element",
      "HTMLElement",
      "HTMLBodyElement",
      "HTMLFrameSetElement",
      "HTMLMediaElement",
      "HTMLVideoElement",
      "HTMLAudioElement",
      "HTMLFormElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "HTMLSelectElement",
      "HTMLButtonElement",
      "HTMLImageElement",
      "HTMLScriptElement",
      "HTMLLinkElement",
      "HTMLIFrameElement",
      "HTMLFrameElement",
      "HTMLObjectElement",
      "HTMLDetailsElement",
      "HTMLDialogElement",
      "HTMLSlotElement",
      "HTMLCanvasElement",
      "HTMLTrackElement",
      "SVGElement",
      "SVGSVGElement",
      "SVGAnimationElement",
      "MathMLElement",
      "XMLHttpRequestEventTarget",
      "XMLHttpRequest",
      "XMLHttpRequestUpload",
      "FileReader",
      "WebSocket",
      "EventSource",
      "Worker",
      "SharedWorker",
      "MessagePort",
      "BroadcastChannel",
      "MediaQueryList",
      "VisualViewport",
      "ScreenOrientation",
      "Screen",
      "AbortSignal",
      "Animation",
      "ServiceWorker",
      "ServiceWorkerRegistration",
      "ServiceWorkerContainer",
      "Notification",
      "IDBDatabase",
      "IDBTransaction",
      "IDBRequest",
      "IDBOpenDBRequest",
      "Performance",
      "BaseAudioContext",
      "AudioContext",
      "AudioScheduledSourceNode",
      "MediaStream",
      "MediaStreamTrack",
      "MediaRecorder",
      "RTCPeerConnection",
      "RTCDataChannel"
    ];

    function getTargetStore(target) {
      let store = handlerStorage.get(target);
      if (!store) {
        store = Object.create(null);
        handlerStorage.set(target, store);
      }
      return store;
    }

    function hookSingleOnDescriptor(holder, propName, isLiveInstance) {
      if (!/^on[a-z]/i.test(propName) || propName.length <= 2) return false;

      let originalDesc;
      try {
        originalDesc = nativeGetOwnPropertyDescriptor(holder, propName);
      } catch (_) {
        return false;
      }
      if (!originalDesc || !originalDesc.configurable) return false;
      if (typeof originalDesc.get !== "function" || typeof originalDesc.set !== "function") {
        return false;
      }

      const eventName = propName.slice(2);
      if (!DiscoveryModule.isValidEventName(eventName)) return false;

      let preExistingFn = null;
      if (isLiveInstance) {
        try {
          const currentVal = nativeReflectApply(originalDesc.get, holder, []);
          if (typeof currentVal === "function") {
            preExistingFn = currentVal;
          }
        } catch (_) {}
      }

      const getter = markAsNative(function () {
        if (
          ConfigStateModule.isDomainActive() &&
          ConfigStateModule.state.settings.interceptInlineHandlers &&
          !ConfigStateModule.isEventEnabled(eventName)
        ) {
          return null;
        }
        if (this && (typeof this === "object" || typeof this === "function")) {
          const store = handlerStorage.get(this);
          if (store && propName in store) {
            return store[propName];
          }
        }
        return nativeReflectApply(originalDesc.get, this, []);
      }, `get ${propName}`);

      const setter = markAsNative(function (fn) {
        if (!this || (typeof this !== "object" && typeof this !== "function")) {
          return nativeReflectApply(originalDesc.set, this, [fn]);
        }

        const store = getTargetStore(this);
        if (typeof fn === "function") {
          store[propName] = fn;
          DiscoveryModule.recordEvent(eventName);

          const wrapped = function (event) {
            if (
              ConfigStateModule.isDomainActive() &&
              ConfigStateModule.state.settings.interceptInlineHandlers &&
              !ConfigStateModule.isEventEnabled(eventName)
            ) {
              ConfigStateModule.log(`Blocked inline ${propName}`);
              if (event && typeof event.stopImmediatePropagation === "function") {
                event.stopImmediatePropagation();
                event.stopPropagation();
              }
              return undefined;
            }
            return nativeReflectApply(fn, this, arguments);
          };
          return nativeReflectApply(originalDesc.set, this, [wrapped]);
        }

        store[propName] = null;
        return nativeReflectApply(originalDesc.set, this, [fn]);
      }, `set ${propName}`);

      try {
        nativeDefineProperty(holder, propName, {
          configurable: true,
          enumerable: Boolean(originalDesc.enumerable),
          get: getter,
          set: setter
        });

        if (preExistingFn) {
          holder[propName] = preExistingFn;
        }
        return true;
      } catch (_) {
        return false;
      }
    }

    function hookHolderOnProperties(holder, isLiveInstance = false) {
      if (!holder || hookedHolders.has(holder)) return [];
      hookedHolders.add(holder);

      const hookedProps = [];
      let names = [];
      try {
        names = nativeGetOwnPropertyNames(holder);
      } catch (_) {
        return hookedProps;
      }

      for (let i = 0; i < names.length; i++) {
        const prop = names[i];
        if (prop.length > 2 && prop.charCodeAt(0) === 111 && prop.charCodeAt(1) === 110) {
          if (hookSingleOnDescriptor(holder, prop, isLiveInstance)) {
            hookedProps.push(prop);
          }
        }
      }
      return hookedProps;
    }

    function wrapRetroactiveInstanceHandlers(instance, candidateProps) {
      if (!instance || !candidateProps || candidateProps.length === 0) return;
      const existingStore = handlerStorage.get(instance);
      for (const prop of candidateProps) {
        if (existingStore && prop in existingStore) continue;
        try {
          const val = instance[prop];
          if (typeof val === "function") {
            instance[prop] = val;
          }
        } catch (_) {}
      }
    }

    function hookSetAttributeOnRealm(win) {
      try {
        const ElemProto = win.Element && win.Element.prototype;
        if (!ElemProto) return;

        if (
          typeof ElemProto.setAttribute === "function" &&
          !ElemProto.setAttribute.__cheaptrick_wrapped__
        ) {
          const origSetAttr = ElemProto.setAttribute;
          const hookedSetAttr = markAsNative(function setAttribute(name, value) {
            if (typeof name === "string" && name.length > 2 && /^on[a-z]/i.test(name)) {
              DiscoveryModule.recordEvent(name.slice(2).toLowerCase());
            }
            return nativeReflectApply(origSetAttr, this, arguments);
          }, "setAttribute");
          hookedSetAttr.__cheaptrick_wrapped__ = true;

          nativeDefineProperty(ElemProto, "setAttribute", {
            configurable: true,
            writable: true,
            enumerable: true,
            value: hookedSetAttr
          });
        }

        if (
          typeof ElemProto.setAttributeNS === "function" &&
          !ElemProto.setAttributeNS.__cheaptrick_wrapped__
        ) {
          const origSetAttrNS = ElemProto.setAttributeNS;
          const hookedSetAttrNS = markAsNative(function setAttributeNS(ns, name, value) {
            if (typeof name === "string" && name.length > 2 && /^on[a-z]/i.test(name)) {
              DiscoveryModule.recordEvent(name.slice(2).toLowerCase());
            }
            return nativeReflectApply(origSetAttrNS, this, arguments);
          }, "setAttributeNS");
          hookedSetAttrNS.__cheaptrick_wrapped__ = true;

          nativeDefineProperty(ElemProto, "setAttributeNS", {
            configurable: true,
            writable: true,
            enumerable: true,
            value: hookedSetAttrNS
          });
        }

        if (
          typeof ElemProto.attachShadow === "function" &&
          !ElemProto.attachShadow.__cheaptrick_wrapped__
        ) {
          const origAttachShadow = ElemProto.attachShadow;
          const hookedAttachShadow = markAsNative(function attachShadow() {
            const shadowRoot = nativeReflectApply(origAttachShadow, this, arguments);
            if (shadowRoot) {
              InterceptorModule.registerShieldTarget(shadowRoot, nativeTargetAdd);
              observeAndScanRoot(shadowRoot);
            }
            return shadowRoot;
          }, "attachShadow");
          hookedAttachShadow.__cheaptrick_wrapped__ = true;

          nativeDefineProperty(ElemProto, "attachShadow", {
            configurable: true,
            writable: true,
            enumerable: true,
            value: hookedAttachShadow
          });
        }
      } catch (_) {}
    }

    let frameElementHookCallback = null;
    function setFrameElementCallback(cb) {
      frameElementHookCallback = cb;
    }

    function scanSingleElement(el, deepRetroactive = false) {
      if (!el || el.nodeType !== 1) return;

      // 1. Check all HTML inline `on*` attributes
      try {
        const attrs = el.attributes;
        if (attrs) {
          for (let i = 0; i < attrs.length; i++) {
            const attrName = attrs[i].name;
            if (attrName && attrName.length > 2 && /^on[a-z]/i.test(attrName)) {
              DiscoveryModule.recordEvent(attrName.slice(2).toLowerCase());
            }
          }
        }
      } catch (_) {}

      // 2. Scan Zone.js (`__zone_symbol__*`) & jQuery listeners attached directly to this element
      RetroactiveScannerModule.scanTargetForFrameworkListeners(el, window);

      if (deepRetroactive && knownElementOnProps.size > 0) {
        wrapRetroactiveInstanceHandlers(el, knownElementOnProps);
      }

      // 3. Scan open shadow root if present
      try {
        if (el.shadowRoot) {
          InterceptorModule.registerShieldTarget(el.shadowRoot, nativeTargetAdd);
          observeAndScanRoot(el.shadowRoot, deepRetroactive);
        }
      } catch (_) {}

      // 4. Patch same-origin iframe / frame / object elements immediately
      const tag = el.tagName;
      if (
        frameElementHookCallback &&
        (tag === "IFRAME" || tag === "FRAME" || tag === "OBJECT")
      ) {
        frameElementHookCallback(el);
      }
    }

    function scanSubtree(rootNode, deepRetroactive = false) {
      if (!rootNode) return;
      if (rootNode.nodeType === 1) {
        scanSingleElement(rootNode, deepRetroactive);
      } else if (rootNode.nodeType === 9 || rootNode.nodeType === 11) {
        RetroactiveScannerModule.scanTargetForFrameworkListeners(rootNode, window);
      }
      if (typeof rootNode.querySelectorAll === "function") {
        try {
          const all = rootNode.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            scanSingleElement(all[i], deepRetroactive);
          }
        } catch (_) {}
      }
    }

    function observeAndScanRoot(root, deepRetroactive = false) {
      if (!root) return;
      scanSubtree(root, deepRetroactive);

      if (observedRoots.has(root) || typeof NativeMutationObserver !== "function") {
        return;
      }
      observedRoots.add(root);

      try {
        const observer = new NativeMutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (m.type === "attributes") {
              const attrName = m.attributeName;
              if (attrName && attrName.length > 2 && /^on[a-z]/i.test(attrName)) {
                DiscoveryModule.recordEvent(attrName.slice(2).toLowerCase());
              }
            } else if (m.type === "childList" && m.addedNodes) {
              for (let j = 0; j < m.addedNodes.length; j++) {
                const node = m.addedNodes[j];
                if (node && node.nodeType === 1) {
                  scanSubtree(node, false);
                }
              }
            }
          }
        });

        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true
        });
      } catch (_) {
        observedRoots.delete(root);
      }
    }

    function patchRealmInlineHandlers(win) {
      if (!win) return;

      // 1. Hook `window` own `on*` descriptors & scan pre-existing Zone/jQuery listeners on `window`
      const winProps = hookHolderOnProperties(win, true);
      winProps.forEach((p) => knownElementOnProps.add(p));
      RetroactiveScannerModule.scanTargetForFrameworkListeners(win, win);

      // 2. Hook all standard WebIDL prototype `on*` descriptors in this realm
      const docProps = [];
      for (let i = 0; i < PROTOTYPE_CONSTRUCTOR_NAMES.length; i++) {
        const ctorName = PROTOTYPE_CONSTRUCTOR_NAMES[i];
        try {
          const ctor = win[ctorName];
          if (ctor && ctor.prototype) {
            const props = hookHolderOnProperties(ctor.prototype, false);
            if (ctorName === "Document" || ctorName === "HTMLDocument") {
              docProps.push(...props);
            }
            if (
              ctorName === "Element" ||
              ctorName === "HTMLElement" ||
              ctorName === "HTMLBodyElement"
            ) {
              props.forEach((p) => knownElementOnProps.add(p));
            }
          }
        } catch (_) {}
      }

      // 3. Hook singleton event-target prototypes
      const singletons = [];
      try {
        if (win.navigation) singletons.push(win.navigation);
        if (win.visualViewport) singletons.push(win.visualViewport);
        if (win.cookieStore) singletons.push(win.cookieStore);
        if (win.navigator) {
          if (win.navigator.connection) singletons.push(win.navigator.connection);
          if (win.navigator.mediaDevices) singletons.push(win.navigator.mediaDevices);
          if (win.navigator.serviceWorker) singletons.push(win.navigator.serviceWorker);
        }
        if (win.document && win.document.fonts) singletons.push(win.document.fonts);
      } catch (_) {}

      for (let i = 0; i < singletons.length; i++) {
        try {
          const proto = nativeGetPrototypeOf(singletons[i]);
          const props = hookHolderOnProperties(proto, false);
          wrapRetroactiveInstanceHandlers(singletons[i], props);
          RetroactiveScannerModule.scanTargetForFrameworkListeners(singletons[i], win);
        } catch (_) {}
      }

      // 4. Retroactively wrap any `document` handlers already assigned before injection
      if (win.document) {
        if (docProps.length > 0) {
          wrapRetroactiveInstanceHandlers(win.document, docProps);
        }
        RetroactiveScannerModule.scanTargetForFrameworkListeners(win.document, win);
      }

      // 5. Hook setAttribute, setAttributeNS, and attachShadow
      hookSetAttributeOnRealm(win);

      // 6. Start live DOM + attribute + retroactive Zone/jQuery scanning
      const startDocScan = () => {
        try {
          InterceptorModule.refreshOwnAddListenersInRealm(win);
          RetroactiveScannerModule.scanTargetForFrameworkListeners(win, win);
          if (win.document) {
            RetroactiveScannerModule.scanTargetForFrameworkListeners(win.document, win);
            observeAndScanRoot(win.document, true);
          }
        } catch (_) {}
      };

      startDocScan();
      try {
        nativeReflectApply(nativeTargetAdd, win, ["readystatechange", startDocScan, true]);
        nativeReflectApply(nativeTargetAdd, win, ["DOMContentLoaded", startDocScan, true]);
        nativeReflectApply(nativeTargetAdd, win, ["load", startDocScan, true]);
      } catch (_) {}
    }

    function scanAll() {
      InterceptorModule.refreshOwnAddListenersInRealm(window);
      RetroactiveScannerModule.scanTargetForFrameworkListeners(window, window);
      if (document) {
        RetroactiveScannerModule.scanTargetForFrameworkListeners(document, window);
        observeAndScanRoot(document, true);
      }
    }

    return {
      patchRealmInlineHandlers,
      observeAndScanRoot,
      setFrameElementCallback,
      scanAll
    };
  })();

  // =========================================================================
  // 7. SpoofModule - Visibility, Focus & Fullscreen State Spoofing
  // =========================================================================
  const SpoofModule = (function () {
    const spoofedDocs = new WeakSet();

    function patchRealmSpoof(win) {
      if (!win || !win.Document || !win.Document.prototype) return;
      const docProto = win.Document.prototype;
      if (spoofedDocs.has(docProto)) return;
      spoofedDocs.add(docProto);

      const origVisState = nativeGetOwnPropertyDescriptor(docProto, "visibilityState");
      const origWebkitVisState = nativeGetOwnPropertyDescriptor(
        docProto,
        "webkitVisibilityState"
      );
      const origHidden = nativeGetOwnPropertyDescriptor(docProto, "hidden");
      const origWebkitHidden = nativeGetOwnPropertyDescriptor(docProto, "webkitHidden");
      const origHasFocus =
        typeof docProto.hasFocus === "function" ? docProto.hasFocus : null;

      const origFullscreenEl = nativeGetOwnPropertyDescriptor(
        docProto,
        "fullscreenElement"
      );
      const origWebkitFullscreenEl = nativeGetOwnPropertyDescriptor(
        docProto,
        "webkitFullscreenElement"
      );
      const origFullscreenBool = nativeGetOwnPropertyDescriptor(docProto, "fullscreen");
      const origWebkitIsFullScreen = nativeGetOwnPropertyDescriptor(
        docProto,
        "webkitIsFullScreen"
      );

      const shouldSpoofVisibility = () =>
        ConfigStateModule.isDomainActive() &&
        ConfigStateModule.state.settings.spoofVisibilityAndFocus &&
        (!ConfigStateModule.isEventEnabled("visibilitychange") ||
          !ConfigStateModule.isEventEnabled("webkitvisibilitychange"));

      const shouldSpoofFocus = () =>
        ConfigStateModule.isDomainActive() &&
        ConfigStateModule.state.settings.spoofVisibilityAndFocus &&
        (!ConfigStateModule.isEventEnabled("blur") ||
          !ConfigStateModule.isEventEnabled("focusout"));

      // Spoof fullscreenElement when fullscreenchange was detected/configured and toggled OFF
      const shouldSpoofFullscreen = () => {
        if (
          !ConfigStateModule.isDomainActive() ||
          !ConfigStateModule.state.settings.spoofVisibilityAndFocus
        ) {
          return false;
        }
        const map = ConfigStateModule.state.listeners;
        return (
          map.fullscreenchange === false ||
          map.webkitfullscreenchange === false ||
          map.mozfullscreenchange === false ||
          map.MSFullscreenChange === false
        );
      };

      try {
        if (origVisState && origVisState.configurable && origVisState.get) {
          nativeDefineProperty(docProto, "visibilityState", {
            configurable: true,
            enumerable: Boolean(origVisState.enumerable),
            get: markAsNative(function () {
              if (shouldSpoofVisibility()) return "visible";
              return nativeReflectApply(origVisState.get, this, []);
            }, "get visibilityState")
          });
        }

        if (
          origWebkitVisState &&
          origWebkitVisState.configurable &&
          origWebkitVisState.get
        ) {
          nativeDefineProperty(docProto, "webkitVisibilityState", {
            configurable: true,
            enumerable: Boolean(origWebkitVisState.enumerable),
            get: markAsNative(function () {
              if (shouldSpoofVisibility()) return "visible";
              return nativeReflectApply(origWebkitVisState.get, this, []);
            }, "get webkitVisibilityState")
          });
        }

        if (origHidden && origHidden.configurable && origHidden.get) {
          nativeDefineProperty(docProto, "hidden", {
            configurable: true,
            enumerable: Boolean(origHidden.enumerable),
            get: markAsNative(function () {
              if (shouldSpoofVisibility()) return false;
              return nativeReflectApply(origHidden.get, this, []);
            }, "get hidden")
          });
        }

        if (origWebkitHidden && origWebkitHidden.configurable && origWebkitHidden.get) {
          nativeDefineProperty(docProto, "webkitHidden", {
            configurable: true,
            enumerable: Boolean(origWebkitHidden.enumerable),
            get: markAsNative(function () {
              if (shouldSpoofVisibility()) return false;
              return nativeReflectApply(origWebkitHidden.get, this, []);
            }, "get webkitHidden")
          });
        }

        if (origHasFocus) {
          nativeDefineProperty(docProto, "hasFocus", {
            configurable: true,
            writable: true,
            enumerable: true,
            value: markAsNative(function hasFocus() {
              if (shouldSpoofFocus()) return true;
              return nativeReflectApply(origHasFocus, this, arguments);
            }, "hasFocus")
          });
        }

        if (origFullscreenEl && origFullscreenEl.configurable && origFullscreenEl.get) {
          nativeDefineProperty(docProto, "fullscreenElement", {
            configurable: true,
            enumerable: Boolean(origFullscreenEl.enumerable),
            get: markAsNative(function () {
              const actual = nativeReflectApply(origFullscreenEl.get, this, []);
              if (shouldSpoofFullscreen()) {
                return actual || this.documentElement || null;
              }
              return actual;
            }, "get fullscreenElement")
          });
        }

        if (
          origWebkitFullscreenEl &&
          origWebkitFullscreenEl.configurable &&
          origWebkitFullscreenEl.get
        ) {
          nativeDefineProperty(docProto, "webkitFullscreenElement", {
            configurable: true,
            enumerable: Boolean(origWebkitFullscreenEl.enumerable),
            get: markAsNative(function () {
              const actual = nativeReflectApply(origWebkitFullscreenEl.get, this, []);
              if (shouldSpoofFullscreen()) {
                return actual || this.documentElement || null;
              }
              return actual;
            }, "get webkitFullscreenElement")
          });
        }

        if (
          origFullscreenBool &&
          origFullscreenBool.configurable &&
          origFullscreenBool.get
        ) {
          nativeDefineProperty(docProto, "fullscreen", {
            configurable: true,
            enumerable: Boolean(origFullscreenBool.enumerable),
            get: markAsNative(function () {
              if (shouldSpoofFullscreen()) return true;
              return nativeReflectApply(origFullscreenBool.get, this, []);
            }, "get fullscreen")
          });
        }

        if (
          origWebkitIsFullScreen &&
          origWebkitIsFullScreen.configurable &&
          origWebkitIsFullScreen.get
        ) {
          nativeDefineProperty(docProto, "webkitIsFullScreen", {
            configurable: true,
            enumerable: Boolean(origWebkitIsFullScreen.enumerable),
            get: markAsNative(function () {
              if (shouldSpoofFullscreen()) return true;
              return nativeReflectApply(origWebkitIsFullScreen.get, this, []);
            }, "get webkitIsFullScreen")
          });
        }
      } catch (_) {}
    }

    return { patchRealmSpoof };
  })();

  // =========================================================================
  // 8. IframeModule - Synchronous Same-Origin Iframe Realm Patching
  // =========================================================================
  const IframeModule = (function () {
    const trackedFrameElements = new WeakSet();
    const hookedFramePrototypes = new WeakSet();

    function patchFullSameOriginRealm(childWin) {
      if (!childWin || childWin === window) return;
      try {
        if (!childWin.EventTarget) return;
        childWin.__CHEAPTRICK_MAIN_VER__ = ENGINE_VERSION;
        childWin.__CHEAPTRICK_MAIN_INITIALIZED__ = true;

        const newlyPatched = InterceptorModule.patchEventTargetRealm(childWin, (doc) => {
          InlineHandlerModule.observeAndScanRoot(doc, true);
        });
        if (newlyPatched) {
          InlineHandlerModule.patchRealmInlineHandlers(childWin);
          SpoofModule.patchRealmSpoof(childWin);
          hookFrameGettersOnRealm(childWin);
        }
      } catch (_) {}
    }

    function tryPatchFrameElement(frameEl) {
      if (!frameEl) return;
      try {
        if (frameEl.contentWindow) {
          patchFullSameOriginRealm(frameEl.contentWindow);
        }
      } catch (_) {}

      if (!trackedFrameElements.has(frameEl)) {
        trackedFrameElements.add(frameEl);
        try {
          nativeReflectApply(nativeTargetAdd, frameEl, [
            "load",
            () => {
              try {
                if (frameEl.contentWindow) {
                  patchFullSameOriginRealm(frameEl.contentWindow);
                }
              } catch (_) {}
            },
            true
          ]);
        } catch (_) {}
      }
    }

    function hookFramePrototypeGetters(FrameProto) {
      if (!FrameProto || hookedFramePrototypes.has(FrameProto)) return;
      hookedFramePrototypes.add(FrameProto);

      try {
        const cwDesc = nativeGetOwnPropertyDescriptor(FrameProto, "contentWindow");
        if (cwDesc && cwDesc.configurable && typeof cwDesc.get === "function") {
          nativeDefineProperty(FrameProto, "contentWindow", {
            configurable: true,
            enumerable: Boolean(cwDesc.enumerable),
            get: markAsNative(function () {
              const win = nativeReflectApply(cwDesc.get, this, []);
              if (win) {
                patchFullSameOriginRealm(win);
              }
              return win;
            }, "get contentWindow")
          });
        }

        const cdDesc = nativeGetOwnPropertyDescriptor(FrameProto, "contentDocument");
        if (cdDesc && cdDesc.configurable && typeof cdDesc.get === "function") {
          nativeDefineProperty(FrameProto, "contentDocument", {
            configurable: true,
            enumerable: Boolean(cdDesc.enumerable),
            get: markAsNative(function () {
              const doc = nativeReflectApply(cdDesc.get, this, []);
              if (doc && doc.defaultView) {
                patchFullSameOriginRealm(doc.defaultView);
              }
              return doc;
            }, "get contentDocument")
          });
        }
      } catch (_) {}
    }

    function hookFrameGettersOnRealm(win) {
      try {
        if (win.HTMLIFrameElement && win.HTMLIFrameElement.prototype) {
          hookFramePrototypeGetters(win.HTMLIFrameElement.prototype);
        }
        if (win.HTMLFrameElement && win.HTMLFrameElement.prototype) {
          hookFramePrototypeGetters(win.HTMLFrameElement.prototype);
        }
        if (win.HTMLObjectElement && win.HTMLObjectElement.prototype) {
          hookFramePrototypeGetters(win.HTMLObjectElement.prototype);
        }
      } catch (_) {}
    }

    function scanFrames(root = document) {
      if (!root || typeof root.querySelectorAll !== "function") return;
      try {
        const frames = root.querySelectorAll("iframe, frame, object");
        for (let i = 0; i < frames.length; i++) {
          tryPatchFrameElement(frames[i]);
        }
      } catch (_) {}
    }

    function init() {
      InlineHandlerModule.setFrameElementCallback(tryPatchFrameElement);
      hookFrameGettersOnRealm(window);
      scanFrames(document);
    }

    return {
      init,
      scanFrames,
      tryPatchFrameElement
    };
  })();

  // =========================================================================
  // 9. BridgeModule - Live Sync, ACK Handshake & Lifecycle Hooks
  // =========================================================================
  const BridgeModule = (function () {
    function runDeepScanAndSync(forceEvenIfInactive = false) {
      InlineHandlerModule.scanAll();
      IframeModule.scanFrames(document);
      DiscoveryModule.resendAllDiscovered(forceEvenIfInactive);
    }

    function init() {
      window.__cheaptrick_trigger_scan__ = () => runDeepScanAndSync(true);

      nativeReflectApply(nativeTargetAdd, window, [
        BRIDGE_EVENTS.CONFIG_TO_MAIN,
        (e) => {
          const payload = parseBridgePayload(e && e.detail);
          if (payload) {
            ConfigStateModule.applyConfig(payload, DiscoveryModule.getDiscoveredList());
          }
        }
      ]);

      nativeReflectApply(nativeTargetAdd, window, [
        BRIDGE_EVENTS.ACK_TO_MAIN,
        (e) => {
          const payload = parseBridgePayload(e && e.detail);
          if (payload && Array.isArray(payload.events)) {
            DiscoveryModule.handleAck(payload.events);
          }
        }
      ]);

      nativeReflectApply(nativeTargetAdd, window, [
        BRIDGE_EVENTS.REQUEST_SYNC,
        (e) => {
          const payload = parseBridgePayload(e && e.detail);
          if (!payload || payload.forceScan !== false) {
            InlineHandlerModule.scanAll();
            IframeModule.scanFrames(document);
          }
          DiscoveryModule.resendAllDiscovered(true);
        }
      ]);

      const flushLifecycle = () => {
        if (!ConfigStateModule.isDomainActive()) return;
        InlineHandlerModule.scanAll();
        IframeModule.scanFrames(document);
        if (DiscoveryModule.getDiscoveredList().length > 0) {
          DiscoveryModule.resendAllDiscovered();
        }
      };

      nativeReflectApply(nativeTargetAdd, window, ["DOMContentLoaded", flushLifecycle, true]);
      nativeReflectApply(nativeTargetAdd, window, ["load", flushLifecycle, true]);
      nativeReflectApply(nativeTargetAdd, window, ["pageshow", flushLifecycle, true]);
    }

    return { init };
  })();

  // Initialize all MAIN world modules immediately at document_start
  BridgeModule.init();
  InterceptorModule.init((resetDoc) => {
    InlineHandlerModule.observeAndScanRoot(resetDoc, true);
  });
  InlineHandlerModule.patchRealmInlineHandlers(window);
  IframeModule.init();
  SpoofModule.patchRealmSpoof(window);
})();
