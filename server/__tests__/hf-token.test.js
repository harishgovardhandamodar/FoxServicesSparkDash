import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmp = mkdtempSync(path.join(os.tmpdir(), "foxdash-hf-"));
process.env.SPARKS_SECRETS_PATH = path.join(tmp, "sparks-secrets.json");
process.env.SECRETS_KEY_PATH = path.join(tmp, ".secrets-key");

const { loadHfToken, saveHfToken, saveSecrets, loadSecrets } = await import("../secretsStore.js");

test.after(() => rmSync(tmp, { recursive: true, force: true }));

test("hf token round-trips encrypted and survives other namespace saves", () => {
  assert.equal(loadHfToken(), null);
  saveHfToken("hf_testtoken1234");
  assert.equal(loadHfToken(), "hf_testtoken1234");
  const raw = readFileSync(process.env.SPARKS_SECRETS_PATH, "utf8");
  assert.ok(!raw.includes("hf_testtoken1234"), "token must not appear in plaintext on disk");

  // Saving SSH passwords (which rewrites the whole file) keeps the token.
  saveSecrets(new Map([["s1", "pw"]]));
  assert.equal(loadHfToken(), "hf_testtoken1234");
  assert.equal(loadSecrets().passwords.get("s1"), "pw");

  saveHfToken(null);
  assert.equal(loadHfToken(), null);
  // Clearing the token does not take the SSH password with it.
  assert.equal(loadSecrets().passwords.get("s1"), "pw");
});
