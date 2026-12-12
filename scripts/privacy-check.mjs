import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// These are deliberate documentation/Unicode regression fixtures, never real accounts.
const fixtureAccounts = new Set(["example", "test-user", "Zoë", "Public", "Default"]);
const rules = [
  ["Windows account path", /[A-Z]:[\\/]+Users[\\/]+([^\\/\r\n"<>\0]+)/gi],
  ["Unix account path", /\/(?:home|Users)\/([^/\r\n"<>\0]+)/g],
  ["Private key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{30,255})\b/g],
  ["API key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,255}\b/g],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
];

export function privacyFindings(bytes) {
  const findings = [];
  const texts = [bytes.toString("utf8"), bytes.toString("utf16le")];
  const swapped = Buffer.from(bytes.subarray(0, bytes.length - bytes.length % 2));
  swapped.swap16();
  texts.push(swapped.toString("utf16le"));
  for (const [kind, pattern] of rules) {
    let count = 0;
    for (const text of texts) {
      for (const match of text.matchAll(pattern)) {
        if (kind.endsWith("account path") && fixtureAccounts.has(match[1])) continue;
        count++;
      }
    }
    if (count) findings.push({ kind, count });
  }
  // Also catch a bare local account name in release metadata or string tables.
  const account = os.userInfo().username;
  if (account.length >= 4 && !fixtureAccounts.has(account)) {
    const count = texts.reduce((n, text) => n + text.toLowerCase().split(account.toLowerCase()).length - 1, 0);
    if (count) findings.push({ kind: "Build account identifier", count });
  }
  return findings;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const requested = process.argv.slice(2);
  const files = requested.length ? requested : execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const failures = [];
  let filesScanned = 0;
  for (const file of files) {
    let content;
    try { content = readFileSync(file); }
    catch (error) {
      // The index still lists tracked files deleted in the working tree.
      if (!requested.length && error.code === "ENOENT") continue;
      throw error;
    }
    filesScanned++;
    const findings = privacyFindings(content);
    if (findings.length) failures.push({ file: path.relative(process.cwd(), path.resolve(file)), findings });
  }
  console.log(JSON.stringify({ filesScanned, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
}
