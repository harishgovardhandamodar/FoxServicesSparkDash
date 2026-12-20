import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessTokenPrompt } from "./AccessTokenDialog";
import { fetchSparks } from "../api/client";
import { getToken, hasSession, logoutSession, requestTokenPrompt } from "../api/authToken";
import { flush, render } from "../testing/render";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * Server stub: every API call needs `accepted` (bearer) or an established mock
 * cookie session; /api/auth/status answers for any token and /api/auth/login
 * exchanges the accepted token for that session.
 */
function stubServer(accepted: string, opts: { loginStatus?: number } = {}) {
  let loggedIn = false;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/auth/logout") {
      loggedIn = false;
      return json({ ok: true });
    }
    if (url === "/api/auth/login") {
      if (opts.loginStatus === 429) return json({ error: "Too many failed authentication attempts" }, 429);
      let token = "";
      try {
        token = String((JSON.parse(String(init?.body ?? "{}")) as { token?: string }).token ?? "");
      } catch {
        token = "";
      }
      if (token !== accepted) return json({ error: "Authentication required" }, 401);
      loggedIn = true;
      return json({ tokenRequired: true, authenticated: true, session: true });
    }
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
    const ok = auth === `Bearer ${accepted}` || loggedIn;
    if (url === "/api/auth/status") return json({ tokenRequired: true, authenticated: ok });
    return ok ? json({ sparks: [] }) : json({ error: "Authentication required" }, 401);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function dialog() {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(label: string) {
  return Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === label)!;
}

async function settle() {
  await flush();
  await flush();
}

describe("AccessTokenPrompt", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    await logoutSession();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.removeItem("foxdashToken");
  });

  it("opens on a 401 and exchanges the accepted token for a cookie session", async () => {
    const fetchMock = stubServer("s3cret");
    render(<AccessTokenPrompt />);
    expect(dialog()).toBeNull();

    await expect(fetchSparks()).rejects.toThrow("Authentication required");
    await settle();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("Access token");

    const input = dialog()!.querySelector<HTMLInputElement>("input")!;
    expect(input.type).toBe("password");
    typeInto(input, "  s3cret ");
    act(() => button("Save").click());
    await settle();

    expect(fetchMock).toHaveBeenCalledWith("/api/auth/status", {
      headers: { Authorization: "Bearer s3cret" },
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "s3cret" }),
    });
    // The token is exchanged for the HttpOnly cookie, not kept in localStorage.
    expect(getToken()).toBe("");
    expect(localStorage.getItem("foxdashToken")).toBeNull();
    expect(hasSession()).toBe(true);
    act(() => vi.advanceTimersByTime(300));
    expect(dialog()).toBeNull();

    // The next request rides the cookie session and succeeds.
    await expect(fetchSparks()).resolves.toEqual({ sparks: [] });
  });

  it("keeps the dialog open with an error when the server rejects the token", async () => {
    stubServer("s3cret");
    render(<AccessTokenPrompt />);
    await expect(fetchSparks()).rejects.toThrow();
    await settle();

    typeInto(dialog()!.querySelector<HTMLInputElement>("input")!, "wrong");
    act(() => button("Save").click());
    await settle();

    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toMatch(/rejected this token/);
    expect(getToken()).toBe("");
    expect(hasSession()).toBe(false);
  });

  it("reports rate limiting after too many failed attempts", async () => {
    stubServer("s3cret", { loginStatus: 429 });
    render(<AccessTokenPrompt />);
    await expect(fetchSparks()).rejects.toThrow();
    await settle();

    typeInto(dialog()!.querySelector<HTMLInputElement>("input")!, "s3cret");
    act(() => button("Save").click());
    await settle();

    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toMatch(/Too many failed attempts/);
    expect(dialog()).not.toBeNull();
    expect(hasSession()).toBe(false);
  });

  it("says the saved token was rejected when it reopens with one stored", async () => {
    localStorage.setItem("foxdashToken", "stale");
    stubServer("s3cret");
    render(<AccessTokenPrompt />);
    await expect(fetchSparks()).rejects.toThrow();
    await settle();

    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toMatch(/saved token was rejected/);
  });

  it("stays closed after Cancel until the token changes or Settings asks", async () => {
    stubServer("s3cret");
    render(<AccessTokenPrompt />);
    await expect(fetchSparks()).rejects.toThrow();
    await settle();
    act(() => button("Cancel").click());
    act(() => vi.advanceTimersByTime(300));
    expect(dialog()).toBeNull();

    await expect(fetchSparks()).rejects.toThrow();
    await settle();
    expect(dialog()).toBeNull();

    act(() => requestTokenPrompt());
    await settle();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
  });
});
