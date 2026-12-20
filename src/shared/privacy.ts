import { useEffect, useState } from "react";

/**
 * Privacy (hide-sensitive) mode: when on, IP addresses, hostnames and other
 * identifying values are masked in display surfaces — handy for screenshots,
 * screen shares and the wall display. Purely a display preference: stored in
 * localStorage like the hour-cycle setting, and applied live via an event so
 * mounted panels re-render without a reload. Edit forms (Add/Edit spark) are
 * intentionally not masked: the user is typing those values there.
 */
export const PRIVACY_STORAGE_KEY = "foxdash.privacyMode";
export const PRIVACY_EVENT = "foxdash:privacy-mode";

/** What a masked value shows. */
export const MASKED_VALUE = "•••";

export function readPrivacyMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(PRIVACY_STORAGE_KEY) === "1";
  } catch {
    /* storage blocked (private mode): fall through to off */
  }
  return false;
}

export function storePrivacyMode(on: boolean): void {
  try {
    localStorage.setItem(PRIVACY_STORAGE_KEY, on ? "1" : "0");
  } catch {
    /* storage blocked: the choice still applies for this session via the event */
  }
}

/** Store + announce a new mode so mounted panels mask/unmask immediately. */
export function applyPrivacyMode(on: boolean): void {
  storePrivacyMode(on);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PRIVACY_EVENT, { detail: on }));
  }
}

/** React state that follows privacy-mode changes from the toggle or other windows. */
export function usePrivacyMode(): boolean {
  const [on, setOn] = useState<boolean>(readPrivacyMode);
  useEffect(() => {
    const onEvent = (e: Event) => {
      const next = (e as CustomEvent<boolean>).detail;
      setOn(typeof next === "boolean" ? next : readPrivacyMode());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === PRIVACY_STORAGE_KEY) setOn(e.newValue === "1");
    };
    window.addEventListener(PRIVACY_EVENT, onEvent);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(PRIVACY_EVENT, onEvent);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return on;
}

/**
 * Mask a single known-sensitive value (an IP, hostname, serial, …) when
 * privacy mode is on. Empty/null values pass through untouched so callers'
 * "no value" rendering (—, Unknown) is preserved rather than masked.
 */
export function maskValue(value: string | null | undefined, hide: boolean = readPrivacyMode()): string {
  if (!value) return value ?? "";
  return hide ? MASKED_VALUE : value;
}

const URL_HOST = /(\b[a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@:]+(?::[^\s/@]*)?@)?[^\s/)]+/gi;
const USER_AT_HOST = /([\w.+-]+)@[\w-]+(?:\.[\w-]+)*/g;
const IPV6 = /\b(?:[0-9a-fA-F]{1,4}:){4,}[0-9a-fA-F:.]*\b|\b[0-9a-fA-F]{0,4}::[0-9a-fA-F:.]*\b/g;
const MAC = /\b(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

/**
 * Mask sensitive fragments inside free text (event messages, copied JSON,
 * external-source labels like `fox-services@host:8210`): URL hosts, `user@host`
 * pairs, IPv6/MAC/IPv4 addresses. Plain words and times (`12:30:45`) are left
 * alone — this only targets address-shaped tokens.
 */
export function maskSensitiveText(text: string, hide: boolean = readPrivacyMode()): string {
  if (!hide || !text) return text;
  return text
    .replace(URL_HOST, `$1${MASKED_VALUE}`)
    .replace(USER_AT_HOST, `$1@${MASKED_VALUE}`)
    .replace(IPV6, MASKED_VALUE)
    .replace(MAC, MASKED_VALUE)
    .replace(IPV4, MASKED_VALUE);
}
