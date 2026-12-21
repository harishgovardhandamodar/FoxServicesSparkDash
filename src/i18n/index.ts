import enServerMessages from "../locales/en/serverMessages.json";
import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import enSettings from "../locales/en/settings.json";
import enShell from "../locales/en/shell.json";
import enOverview from "../locales/en/overview.json";
import enSpark from "../locales/en/spark.json";
import enStatistics from "../locales/en/statistics.json";
import enActivity from "../locales/en/activity.json";
import enDevices from "../locales/en/devices.json";
import enHardware from "../locales/en/hardware.json";
import enBenchmarks from "../locales/en/benchmarks.json";
import enTooleval from "../locales/en/tooleval.json";
import enToolMessages from "../locales/en/toolMessages.json";
import enShareCards from "../locales/en/shareCards.json";
import enShowcase from "../locales/en/showcase.json";
import enTraining from "../locales/en/training.json";
import enApiKeys from "../locales/en/apiKeys.json";
import enStorage from "../locales/en/storage.json";
import enDiagnostics from "../locales/en/diagnostics.json";
import enHallucination from "../locales/en/hallucination.json";
import enTerminal from "../locales/en/terminal.json";
import enDesign from "../locales/en/design.json";
import enCluster from "../locales/en/cluster.json";

export type Locale = "en";
export const LOCALE_STORAGE_KEY = "foxdash-locale";

/** English is the only supported language; every other tag is unsupported. */
export function normalizeLocale(value: string | null | undefined): Locale | null {
  if (!value) return null;
  const tag = value.toLowerCase().replace(/_/g, "-");
  return tag === "en" || tag.startsWith("en-") ? "en" : null;
}

export function detectLocale(): Locale {
  try {
    const stored = normalizeLocale(localStorage.getItem(LOCALE_STORAGE_KEY));
    if (stored) return stored;
  } catch { /* Browser storage is optional. */ }
  return normalizeLocale(typeof navigator === "undefined" ? null : navigator.language) ?? "en";
}

// One bundled loader for this small foundation. English catalogs are the source
// of truth; subsequent pages add namespaces rather than parallel loaders.
export const i18n = createInstance();
void i18n.use(initReactI18next).init({
  resources: {
    en: { settings: enSettings, shell: enShell, overview: enOverview, spark: enSpark, activity: enActivity, statistics: enStatistics, devices: enDevices, hardware: enHardware, shareCards: enShareCards, toolMessages: enToolMessages, tooleval: enTooleval, benchmarks: enBenchmarks, showcase: enShowcase, apiKeys: enApiKeys, training: enTraining, storage: enStorage, diagnostics: enDiagnostics, hallucination: enHallucination, terminal: enTerminal, design: enDesign, cluster: enCluster, serverMessages: enServerMessages },
  },
  lng: detectLocale(),
  fallbackLng: "en",
  supportedLngs: ["en"],
  load: "currentOnly",
  defaultNS: "settings",
  ns: ["settings", "shell", "overview", "spark", "activity", "statistics", "devices", "hardware", "shareCards", "toolMessages", "tooleval", "benchmarks", "showcase", "apiKeys", "training", "storage", "diagnostics", "hallucination", "terminal", "design", "cluster", "serverMessages"],
  interpolation: { escapeValue: false },
  returnEmptyString: false,
  initAsync: false,
});

function updateDocumentLanguage() {
  if (typeof document !== "undefined") document.documentElement.lang = i18n.resolvedLanguage ?? "en";
}
i18n.on("languageChanged", updateDocumentLanguage);
updateDocumentLanguage();

export async function setLocale(locale: Locale): Promise<void> {
  await i18n.changeLanguage(locale);
  try { localStorage.setItem(LOCALE_STORAGE_KEY, locale); } catch { /* Switching still works without storage. */ }
}
