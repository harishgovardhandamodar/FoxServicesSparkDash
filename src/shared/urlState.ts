/**
 * URL-synced view state: pages keep their range/filters/grouping in the
 * query string so Back/Forward and shared links restore the same view.
 * Precedence is URL > persisted local preference > page default. Writes use
 * history.replaceState (no reload, no history spam); popstate is the signal
 * to re-read when the user navigates Back/Forward.
 */
export function readViewParam(key: string): string | null {
  try {
    return new URLSearchParams(window.location.search).get(key);
  } catch {
    return null;
  }
}

export function readViewParamAllowed<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const raw = readViewParam(key);
  return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

/** Merge params into the current URL (null/undefined deletes). Never navigates. */
export function writeViewParams(patch: Record<string, string | null | undefined>): void {
  try {
    const params = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(patch)) {
      if (value == null || value === "") params.delete(key);
      else params.set(key, value);
    }
    const qs = params.toString();
    const url = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    window.history.replaceState(window.history.state, "", url);
  } catch {
    /* history unavailable (jsdom/embedded): view state still works in-memory */
  }
}

/** Subscribe to Back/Forward navigation. Returns an unsubscribe function. */
export function onViewParamsChange(callback: () => void): () => void {
  const handler = () => callback();
  window.addEventListener("popstate", handler);
  return () => window.removeEventListener("popstate", handler);
}

/** Copy the current absolute URL (the shareable view link) to the clipboard. */
export async function copyViewLink(): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(window.location.href);
    return true;
  } catch {
    return false;
  }
}

/**
 * Push a new path with query params and notify the router (popstate), for
 * cross-page jumps that carry view state with them (e.g. chart marker →
 * Activity search). The app router listens for popstate and switches pages.
 */
export function pushViewUrl(pathname: string, params: Record<string, string | null | undefined>): void {
  try {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") qs.set(key, value);
    }
    const query = qs.toString();
    window.history.pushState(null, "", `${pathname}${query ? `?${query}` : ""}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  } catch {
    /* history unavailable: the jump is best-effort */
  }
}
