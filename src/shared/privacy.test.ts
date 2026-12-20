import { afterEach, describe, expect, it } from "vitest";
import {
  MASKED_VALUE,
  applyPrivacyMode,
  maskSensitiveText,
  maskValue,
  readPrivacyMode,
} from "./privacy";

afterEach(() => {
  applyPrivacyMode(false);
  localStorage.clear();
});

describe("privacy mode storage", () => {
  it("defaults off and round-trips through localStorage + the change event", () => {
    expect(readPrivacyMode()).toBe(false);
    applyPrivacyMode(true);
    expect(readPrivacyMode()).toBe(true);
    expect(localStorage.getItem("foxdash.privacyMode")).toBe("1");
    applyPrivacyMode(false);
    expect(readPrivacyMode()).toBe(false);
  });
});

describe("maskValue", () => {
  it("masks a present value only when hiding", () => {
    expect(maskValue("192.168.1.50", true)).toBe(MASKED_VALUE);
    expect(maskValue("192.168.1.50", false)).toBe("192.168.1.50");
    expect(maskValue("axiom-dgx", true)).toBe(MASKED_VALUE);
  });

  it("passes empty values through so Unknown/— rendering is preserved", () => {
    expect(maskValue("", true)).toBe("");
    expect(maskValue(null, true)).toBe("");
    expect(maskValue(undefined, true)).toBe("");
  });
});

describe("maskSensitiveText", () => {
  it("masks IPv4, MAC, URL hosts and user@host fragments in free text", () => {
    expect(maskSensitiveText("spark at 192.168.1.50 refused", true)).toBe(`spark at ${MASKED_VALUE} refused`);
    expect(maskSensitiveText("link 3c:22:fb:12:34:56 down", true)).toBe(`link ${MASKED_VALUE} down`);
    expect(maskSensitiveText("open http://192.168.1.9:3000/x now", true)).toBe(`open http://${MASKED_VALUE}/x now`);
    expect(maskSensitiveText("fox-services@axiom-dgx:8210 configured", true)).toBe(`fox-services@${MASKED_VALUE}:8210 configured`);
    expect(maskSensitiveText("mail bob@example.com bounced", true)).toBe(`mail bob@${MASKED_VALUE} bounced`);
    expect(maskSensitiveText("v6 fe80::1ff:fe23:4567 up", true)).toBe(`v6 ${MASKED_VALUE} up`);
  });

  it("leaves ordinary text, times and the off state untouched", () => {
    expect(maskSensitiveText("at 12:30:45 temp rose", true)).toBe("at 12:30:45 temp rose");
    expect(maskSensitiveText("spark at 192.168.1.50 refused", false)).toBe("spark at 192.168.1.50 refused");
    expect(maskSensitiveText("", true)).toBe("");
  });
});
