import { test } from "node:test";
import assert from "node:assert/strict";
import { publicReport, publicText } from "./privacy.mjs";
import { privacyFindings } from "./privacy-check.mjs";

test("nested reports redact real local roots without changing check results", () => {
  const result = publicReport({ executable: process.cwd() + "/hub.exe", nested: { home: process.cwd() }, checks: ["passed"], pageErrors: [], error: "arbitrary credential content" });
  assert.equal(result.executable, "[local-path]/hub.exe");
  assert.equal(result.nested.home, "[local-path]");
  assert.deepEqual(result.checks, ["passed"]);
  assert.deepEqual(result.pageErrors, []);
  assert.ok(!result.error.includes("credential"));
  const credentials = publicReport({ env: { REDDIT_ACCESS_TOKEN: "private-canary", clientSecret: "private-canary" }, secretsIncluded: false });
  assert.ok(!JSON.stringify(credentials).includes("private-canary"));
  assert.equal(credentials.secretsIncluded, false);
  assert.equal(publicText('path D:\\Profiles\\person\\repo', ['D:\\Profiles\\person']), 'path [local-path]\\repo');
});

test("publication gate detects paths in UTF-8 and both UTF-16 byte orders", () => {
  const privatePath = "C:" + "\\Users\\" + "privacy-canary" + "\\project";
  for (const bytes of [Buffer.from(privatePath), Buffer.from(privatePath, "utf16le"), Buffer.from(privatePath, "utf16le").swap16()]) {
    assert.ok(privacyFindings(bytes).some((finding) => finding.kind === "Windows account path"));
  }
  assert.deepEqual(privacyFindings(Buffer.from("C:\\Users\\example\\project")), []);
});

test("publication gate detects credential formats without exposing their values", () => {
  const canary = "ghp" + "_" + "x".repeat(36);
  const findings = privacyFindings(Buffer.from(canary));
  assert.equal(findings[0].kind, "GitHub token");
  assert.ok(!JSON.stringify(findings).includes(canary));
});
