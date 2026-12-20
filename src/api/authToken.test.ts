import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authHeaders,
  clearToken,
  credentialKey,
  fetchAuthStatus,
  getRole,
  getToken,
  hasCredential,
  hasSession,
  loginWithToken,
  logoutSession,
  onAuthRequired,
  onRoleChange,
  onTokenChange,
  reportAuthRequired,
  requestTokenPrompt,
  setToken,
} from "./authToken";

describe("authToken storage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem("foxdashToken");
    vi.unstubAllGlobals();
  });

  it("reads, writes and clears the same foxdashToken key the UI always used", () => {
    expect(getToken()).toBe("");
    localStorage.setItem("foxdashToken", "from-devtools");
    expect(getToken()).toBe("from-devtools");

    setToken("  s3cret \n");
    expect(localStorage.getItem("foxdashToken")).toBe("s3cret");
    expect(getToken()).toBe("s3cret");

    clearToken();
    expect(localStorage.getItem("foxdashToken")).toBeNull();
    expect(getToken()).toBe("");
  });

  it("treats saving an empty token as clearing it", () => {
    setToken("s3cret");
    setToken("   ");
    expect(localStorage.getItem("foxdashToken")).toBeNull();
  });

  it("builds the bearer header from the live token, or none without one", () => {
    expect(authHeaders()).toEqual({});
    setToken("abc");
    expect(authHeaders()).toEqual({ Authorization: "Bearer abc" });
    expect(authHeaders("other")).toEqual({ Authorization: "Bearer other" });
  });

  it("notifies token listeners on a real change only", () => {
    const seen: string[] = [];
    const off = onTokenChange((t) => seen.push(t));
    setToken("one");
    setToken("one");
    setToken("two");
    clearToken();
    clearToken();
    off();
    setToken("three");
    expect(seen).toEqual(["one", "two", ""]);
  });

  it("survives storage that throws (private mode, blocked site data)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(getToken()).toBe("");
    expect(() => setToken("x")).not.toThrow();
    expect(() => clearToken()).not.toThrow();
  });
});

describe("authToken signals and status", () => {
  afterEach(async () => {
    await logoutSession();
    vi.restoreAllMocks();
    localStorage.removeItem("foxdashToken");
    vi.unstubAllGlobals();
  });

  it("tells subscribers why the prompt is wanted", () => {
    const reasons: string[] = [];
    const off = onAuthRequired((r) => reasons.push(r));
    reportAuthRequired();
    requestTokenPrompt();
    off();
    reportAuthRequired();
    expect(reasons).toEqual(["rejected", "manual"]);
  });

  it("asks /api/auth/status with the candidate token instead of the stored one", async () => {
    setToken("stored");
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ tokenRequired: true, authenticated: true }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchAuthStatus("candidate")).resolves.toEqual({ tokenRequired: true, authenticated: true, role: null });
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/status", {
      headers: { Authorization: "Bearer candidate" },
    });

    await fetchAuthStatus();
    expect((fetchMock.mock.calls[1] as unknown[])[1]).toEqual({ headers: { Authorization: "Bearer stored" } });
  });

  it("exchanges a token for a cookie session and keeps it out of localStorage", async () => {
    setToken("old-local");
    const seen: string[] = [];
    const off = onTokenChange((value) => seen.push(value));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ tokenRequired: true, authenticated: true, session: true }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(loginWithToken("  s3cret ")).resolves.toBe("session");
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "s3cret" }),
    });
    expect(getToken()).toBe("");
    expect(localStorage.getItem("foxdashToken")).toBeNull();
    expect(hasSession()).toBe(true);
    expect(hasCredential()).toBe(true);
    expect(credentialKey()).toBe("session");
    expect(seen).toEqual([""]);
    off();
  });

  it("reports rejected and rate-limited logins without storing the token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await expect(loginWithToken("wrong")).resolves.toBe("rejected");
    expect(hasSession()).toBe(false);
    expect(getToken()).toBe("");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429 })));
    await expect(loginWithToken("wrong")).resolves.toBe("rateLimited");
    expect(hasSession()).toBe(false);
    expect(getToken()).toBe("");
  });

  it("falls back to a local bearer token when the exchange endpoint is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    await expect(loginWithToken("legacy")).resolves.toBe("local");
    expect(getToken()).toBe("legacy");
    expect(hasSession()).toBe(false);
    expect(credentialKey()).toBe("token:legacy");
  });

  it("logout clears both the cookie session and any local token", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/auth/login") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url === "/api/auth/logout") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await loginWithToken("s3cret");
    expect(hasSession()).toBe(true);
    setToken("local-extra");

    await logoutSession();
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
    expect(hasSession()).toBe(false);
    expect(getToken()).toBe("");
    expect(hasCredential()).toBe(false);
    expect(credentialKey()).toBe("none");
  });

  it("confirms an existing cookie session when status answers without a local token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ tokenRequired: true, authenticated: true }), { status: 200 })
      )
    );
    await fetchAuthStatus();
    expect(getToken()).toBe("");
    expect(hasSession()).toBe(true);
    expect(hasCredential()).toBe(true);
  });

  it("tracks the read-only role from login and status, and clears it on logout", async () => {
    const roles: Array<string | null> = [];
    const off = onRoleChange((r) => roles.push(r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/auth/login"
          ? new Response(JSON.stringify({ tokenRequired: true, authenticated: true, session: true, role: "readonly" }), { status: 200 })
          : new Response(JSON.stringify({ tokenRequired: true, authenticated: true, role: "readonly" }), { status: 200 })
      )
    );

    await loginWithToken("viewer-secret");
    expect(getRole()).toBe("readonly");

    const status = await fetchAuthStatus();
    expect(status.role).toBe("readonly");
    expect(getRole()).toBe("readonly");

    await logoutSession();
    expect(getRole()).toBeNull();
    expect(roles).toContain("readonly");
    expect(roles[roles.length - 1]).toBeNull();
    off();
  });

  it("does not let a candidate-token check overwrite the tracked role", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ tokenRequired: true, authenticated: true, role: "admin" }), { status: 200 })
      )
    );
    await fetchAuthStatus();
    expect(getRole()).toBe("admin");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ tokenRequired: true, authenticated: true, role: "readonly" }), { status: 200 })
      )
    );
    await fetchAuthStatus("some-other-token");
    expect(getRole()).toBe("admin");
  });
});
