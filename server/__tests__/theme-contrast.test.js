import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const css = await readFile(path.resolve(import.meta.dirname, "../../src/index.css"), "utf8");

function luminance(hex) {
  const c = hex.replace("#", "");
  const channels = [0, 2, 4].map((i) => {
    const v = parseInt(c.substr(i, 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

function themeVars(theme) {
  const match = new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]+)\\}`).exec(css);
  assert.ok(match, `theme block missing: ${theme}`);
  const vars = {};
  for (const m of match[1].matchAll(/(--color-[\w-]+):\s*(#[0-9a-fA-F]{3,8})/g)) vars[m[1]] = m[2];
  return vars;
}

/** Text-bearing token pairs that must meet WCAG AA (4.5:1) on every theme. */
const TEXT_PAIRS = [
  ["--color-text", "--color-base"],
  ["--color-text-strong", "--color-surface"],
  ["--color-muted", "--color-base"],
  ["--color-muted", "--color-surface"],
  ["--color-faint", "--color-base"],
  ["--color-faint", "--color-surface"],
  ["--color-accent-text", "--color-base"],
  ["--color-success", "--color-base"],
  ["--color-warning", "--color-base"],
  ["--color-danger", "--color-base"],
];

test("every theme keeps body-text tokens at WCAG AA contrast (4.5:1)", () => {
  for (const theme of ["light", "dark", "white", "oled"]) {
    const vars = themeVars(theme);
    for (const [fg, bg] of TEXT_PAIRS) {
      assert.ok(vars[fg], `${theme} ${fg} missing`);
      assert.ok(vars[bg], `${theme} ${bg} missing`);
      const ratio = contrast(vars[fg], vars[bg]);
      assert.ok(ratio >= 4.5, `${theme} ${fg} on ${bg}: ${ratio.toFixed(2)} < 4.5`);
    }
  }
});
