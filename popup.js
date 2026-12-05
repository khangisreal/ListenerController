/**
 * ListenerController - Popup Controller (ES Module)
 * Connects UI events with the background serialized write queue, i18n, theme switcher,
 * active-tab quick detection, and multi-frame deep rescanning.
 */

import { STORAGE_KEYS } from "./config/settings.js";
import {
  migrateLegacyStorage,
  getState,
  addDomain,
  removeDomain,
  setDomainExpanded,
  setEventListenerState,
  setAllListenersForDomain,
  updateSettings,
  normalizeDomain,
  findMatchingDomain
} from "./modules/storage.js";
import {
  applyThemeAndTranslations,
  renderDomainBoxes,
  renderSettingsPanel
} from "./modules/ui.js";

// Apply cached theme synchronously on frame 0 so opening the popup never flashes from light to dark
try {
  const cachedTheme = localStorage.getItem("__cheaptrick_ui_theme__");
  if (cachedTheme === "dark" || cachedTheme === "light") {
    document.body.setAttribute("data-theme", cachedTheme);
  }
} catch (_) {}

document.addEventListener("DOMContentLoaded", async () => {
  const headerTitle = document.getElementById("headerTitle");
  const domainInput = document.getElementById("domainInput");
  const addBtn = document.getElementById("addBtn");
  const addCurrentTabBtn = document.getElementById("addCurrentTabBtn");
  const domainList = document.getElementById("domainList");
  const domainListBox = document.getElementById("domainListBox");
  const langToggleBtn = document.getElementById("langToggleBtn");
  const langCode = document.getElementById("langCode");
  const themeToggleBtn = document.getElementById("themeToggleBtn");
  const settingsToggleBtn = document.getElementById("settingsToggleBtn");
  const settingsPanel = document.getElementById("settingsPanel");

  let activeTabDomain = "";

  async function detectActiveTabDomain() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (tab && tab.url && /^https?:\/\//i.test(tab.url)) {
        activeTabDomain = normalizeDomain(new URL(tab.url).hostname);
      } else {
        activeTabDomain = "";
      }
    } catch (_) {
      activeTabDomain = "";
    }
  }

  /**
   * Route storage mutations through `background.js`'s serialized `enqueueWrite` queue
   * so UI interactions never clobber concurrent event listener discoveries from tabs.
   */
  async function mutateViaBackground(operation, payload = {}, fallbackFn) {
    try {
      const res = await chrome.runtime.sendMessage({
        action: "mutateStorage",
        operation,
        ...payload
      });
      if (res && res.status === "ok") {
        return res;
      }
    } catch (_) {
      // Fallback if service worker was temporarily unreachable
    }
    if (typeof fallbackFn === "function") {
      return fallbackFn();
    }
    return {};
  }

  // Coalesce rapid concurrent UI refreshes when background tabs discover multiple batches
  let refreshInFlight = false;
  let refreshQueued = false;

  async function refreshUI() {
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;

    try {
      do {
        refreshQueued = false;
        const { domainsData, settings } = await getState();
        const activeMatchedDomain = activeTabDomain
          ? findMatchingDomain(activeTabDomain, domainsData)
          : null;

        // Show "+ Current Tab" button if active tab is an http(s) site not yet configured
        if (addCurrentTabBtn) {
          const showQuickAdd = Boolean(activeTabDomain && !activeMatchedDomain);
          addCurrentTabBtn.classList.toggle("hidden", !showQuickAdd);
        }

        applyThemeAndTranslations({
          settings,
          headerTitleEl: headerTitle,
          domainInputEl: domainInput,
          addBtnEl: addBtn,
          addCurrentTabBtnEl: addCurrentTabBtn,
          langToggleBtnEl: langToggleBtn,
          langCodeEl: langCode,
          themeToggleBtnEl: themeToggleBtn,
          settingsToggleBtnEl: settingsToggleBtn
        });

        renderDomainBoxes({
          domainListEl: domainList,
          domainListBoxEl: domainListBox,
          domainsData,
          settings,
          activeMatchedDomain,
          onToggleExpand: async (domain, expanded) => {
            await mutateViaBackground(
              "setDomainExpanded",
              { domain, expanded },
              () => setDomainExpanded(domain, expanded)
            );
            if (expanded) {
              chrome.runtime
                .sendMessage({ action: "rescanDomain", domain })
                .catch(() => {});
            }
            await refreshUI();
          },
          onDeleteDomain: async (domain) => {
            await mutateViaBackground("removeDomain", { domain }, async () => {
              const updatedDomains = await removeDomain(domain);
              chrome.runtime
                .sendMessage({
                  action: "updateDomains",
                  domains: Object.keys(updatedDomains || {})
                })
                .catch(() => {});
              return { domainsData: updatedDomains };
            });
            await refreshUI();
          },
          onToggleListener: async (domain, eventName, isEnabled) => {
            await mutateViaBackground(
              "setEventListenerState",
              { domain, eventName, isEnabled },
              () => setEventListenerState(domain, eventName, isEnabled)
            );
            await refreshUI();
          },
          onToggleAllListeners: async (domain, isEnabled) => {
            await mutateViaBackground(
              "setAllListenersForDomain",
              { domain, isEnabled },
              () => setAllListenersForDomain(domain, isEnabled)
            );
            await refreshUI();
          },
          onRescanDomain: async (domain) => {
            await chrome.runtime
              .sendMessage({ action: "rescanDomain", domain })
              .catch(() => {});
            await new Promise((r) => setTimeout(r, 180));
            await refreshUI();
          }
        });

        renderSettingsPanel(settingsPanel, settings, async (partialSettings) => {
          await mutateViaBackground(
            "updateSettings",
            { partialSettings },
            () => updateSettings(partialSettings)
          );
          await refreshUI();
        });
      } while (refreshQueued);
    } finally {
      refreshInFlight = false;
    }
  }

  async function handleAddDomainValue(rawValue) {
    const res = await mutateViaBackground(
      "addDomain",
      { rawDomain: rawValue },
      async () => {
        const fallbackRes = await addDomain(rawValue);
        if (fallbackRes.added) {
          await chrome.runtime
            .sendMessage({
              action: "updateDomains",
              domains: Object.keys(fallbackRes.domainsData || {})
            })
            .catch(() => {});
        }
        return fallbackRes;
      }
    );

    if (res && res.added) {
      domainInput.value = "";
      await refreshUI();
      return true;
    }
    return false;
  }

  async function handleAddDomain() {
    const rawValue = domainInput.value;
    const added = await handleAddDomainValue(rawValue);
    if (!added && rawValue.trim()) {
      domainInput.select();
    }
  }

  addBtn.addEventListener("click", handleAddDomain);

  if (addCurrentTabBtn) {
    addCurrentTabBtn.addEventListener("click", async () => {
      if (!activeTabDomain) return;
      await handleAddDomainValue(activeTabDomain);
    });
  }

  domainInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddDomain();
    }
  });

  // Language Switcher (VI <-> EN)
  langToggleBtn.addEventListener("click", async () => {
    const { settings } = await getState();
    const nextLang = settings.language === "en" ? "vi" : "en";
    await mutateViaBackground(
      "updateSettings",
      { partialSettings: { language: nextLang } },
      () => updateSettings({ language: nextLang })
    );
    await refreshUI();
  });

  // Light / Dark Mode Switcher (enable smooth CSS transition only on user click)
  themeToggleBtn.addEventListener("click", async () => {
    document.body.classList.add("theme-animate");
    const { settings } = await getState();
    const nextTheme = settings.theme === "dark" ? "light" : "dark";
    await mutateViaBackground(
      "updateSettings",
      { partialSettings: { theme: nextTheme } },
      () => updateSettings({ theme: nextTheme })
    );
    await refreshUI();
  });

  // Settings Panel Toggle
  settingsToggleBtn.addEventListener("click", () => {
    const isOpen = settingsPanel.classList.toggle("open");
    settingsToggleBtn.classList.toggle("active", isOpen);
  });

  // Live-update popup UI when websites discover new event listeners in the background
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (
      areaName === "local" &&
      (changes[STORAGE_KEYS.DOMAINS_DATA] || changes[STORAGE_KEYS.SETTINGS])
    ) {
      refreshUI();
    }
  });

  // Initialize state, detect active tab, and request open tabs & subframes to flush all listeners
  await migrateLegacyStorage();
  await detectActiveTabDomain();
  await refreshUI();
  chrome.runtime.sendMessage({ action: "syncOpenTabs" }).catch(() => {});
});
