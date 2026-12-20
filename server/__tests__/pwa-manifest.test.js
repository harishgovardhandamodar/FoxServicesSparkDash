import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const readJson = async (rel) => JSON.parse(await readFile(path.join(root, rel), "utf8"));

test("PWA manifest declares shortcuts, display override and existing icons/screenshots", async () => {
  const manifest = await readJson("public/manifest.webmanifest");

  assert.equal(manifest.display, "standalone");
  assert.deepEqual(manifest.display_override, ["standalone", "minimal-ui", "browser"]);
  assert.equal(manifest.theme_color, "#0a0c0f");
  assert.equal(manifest.background_color, "#0a0c0f");

  const shortcutUrls = (manifest.shortcuts ?? []).map((s) => s.url);
  assert.deepEqual(shortcutUrls, ["/tokens", "/activity", "/kiosk"]);
  for (const shortcut of manifest.shortcuts) {
    assert.ok(shortcut.name, "shortcut needs a name");
    assert.ok(Array.isArray(shortcut.icons) && shortcut.icons.length > 0, "shortcut needs an icon");
  }

  const assetPaths = [
    ...(manifest.icons ?? []).map((i) => i.src),
    ...(manifest.shortcuts ?? []).flatMap((s) => (s.icons ?? []).map((i) => i.src)),
    ...(manifest.screenshots ?? []).map((s) => s.src),
  ];
  assert.ok(assetPaths.length > 0);
  for (const asset of assetPaths) {
    assert.ok(asset.startsWith("/"), `${asset} must be origin-relative`);
    await access(path.join(root, "public", asset));
  }
  for (const shot of manifest.screenshots ?? []) {
    assert.match(shot.sizes, /^\d+x\d+$/, `screenshot ${shot.src} needs sizes`);
    assert.ok(shot.type === "image/png" || shot.type === "image/jpeg" || shot.type === "image/webp");
  }
});

test("index.html carries the iOS standalone metas the manifest cannot express", async () => {
  const html = await readFile(path.join(root, "index.html"), "utf8");
  for (const needle of [
    'name="apple-mobile-web-app-capable"',
    'name="apple-mobile-web-app-status-bar-style"',
    'name="apple-mobile-web-app-title" content="Fox-Dash"',
    'rel="apple-touch-icon"',
    'name="theme-color"',
    'rel="manifest"',
  ]) {
    assert.ok(html.includes(needle), `index.html missing ${needle}`);
  }
});
