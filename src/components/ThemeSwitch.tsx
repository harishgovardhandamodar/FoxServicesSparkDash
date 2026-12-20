import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { SunIcon, SunDimIcon, MoonIcon, MoonStarIcon, AutoThemeIcon } from "./ui/icons";
import {
  THEME_PREFERENCES,
  THEME_SCHEDULE_KEY,
  THEME_STORAGE_KEY,
  isThemePreference,
  readThemePreference,
  readThemeSchedule,
  resolveTheme,
  storeThemePreference,
  systemPrefersDark,
  themeColorFor,
  type ManualTheme,
  type ThemePreference,
} from "../shared/theme";

export function ThemeSwitch() {
  const { t } = useTranslation("shell");
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState<boolean>(() => systemPrefersDark());
  const [schedule, setSchedule] = useState<boolean>(() => readThemeSchedule());
  const [clock, setClock] = useState<number>(() => Date.now());
  const resolved = resolveTheme(preference, { systemDark, schedule, now: new Date(clock) });

  const nameOf = (theme: ManualTheme) => {
    switch (theme) {
      case "white":
        return t("theme.white");
      case "light":
        return t("theme.light");
      case "dark":
        return t("theme.dark");
      case "oled":
        return t("theme.oled");
    }
  };
  const themeLabel =
    preference === "auto"
      ? t("theme.autoResolved", { theme: nameOf(resolved) })
      : nameOf(preference);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolved);
    // Keep browser/PWA chrome (address bar, installed-app bar) on the theme base colour.
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", themeColorFor(resolved));
    storeThemePreference(preference);
    // The switch can be mounted twice (sidebar and phone bar): tell the other copy.
    window.dispatchEvent(new CustomEvent("foxdash:set-theme", { detail: preference }));
  }, [preference, resolved]);

  // Follow OS colour-scheme changes while Auto (without schedule) is selected.
  useEffect(() => {
    let mq: MediaQueryList | undefined;
    try {
      mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    } catch {
      mq = undefined;
    }
    if (!mq) return;
    setSystemDark(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener?.(onChange);
    return () => mq.removeListener?.(onChange);
  }, []);

  // A schedule boundary only changes at the top of the hour, but a short tick
  // also tracks sleep/wake and manual clock changes.
  useEffect(() => {
    if (preference !== "auto" || !schedule) return;
    const timer = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [preference, schedule]);

  const toggle = () =>
    setPreference((current) => {
      const idx = THEME_PREFERENCES.indexOf(current);
      return THEME_PREFERENCES[(idx + 1) % THEME_PREFERENCES.length];
    });

  // The command palette asks for a theme change through a window event.
  useEffect(() => {
    const onCycle = () =>
      setPreference((current) => THEME_PREFERENCES[(THEME_PREFERENCES.indexOf(current) + 1) % THEME_PREFERENCES.length]);
    // The Settings theme picker announces an explicit choice the same way.
    const onSet = (e: Event) => {
      const next = (e as CustomEvent<ThemePreference>).detail;
      if (isThemePreference(next)) setPreference(next);
    };
    const onSchedule = (e: Event) => {
      const next = (e as CustomEvent<boolean>).detail;
      if (typeof next === "boolean") setSchedule(next);
      else setSchedule(readThemeSchedule());
      setClock(Date.now());
    };
    // Another window (e.g. the Showcase) changed the theme: follow it.
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY && isThemePreference(e.newValue)) setPreference(e.newValue);
      if (e.key === THEME_SCHEDULE_KEY) {
        setSchedule(e.newValue === "1");
        setClock(Date.now());
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("foxdash:cycle-theme", onCycle);
    window.addEventListener("foxdash:set-theme", onSet);
    window.addEventListener("foxdash:theme-schedule", onSchedule);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("foxdash:cycle-theme", onCycle);
      window.removeEventListener("foxdash:set-theme", onSet);
      window.removeEventListener("foxdash:theme-schedule", onSchedule);
    };
  }, []);

  const Icon =
    preference === "white"
      ? SunIcon
      : preference === "light"
        ? SunDimIcon
        : preference === "dark"
          ? MoonIcon
          : preference === "oled"
            ? MoonStarIcon
            : AutoThemeIcon;

  return (
    <button
      type="button"
      onClick={toggle}
      className="icon-circle"
      title={t("theme.title", { theme: themeLabel })}
      aria-label={t("theme.switchLabel", { theme: themeLabel })}
    >
      <Icon className="h-3.5 w-3.5" />
    </button>
  );
}
