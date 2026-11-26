// Tests for scripts/release-npm.mjs and the policy of .github/workflows/publish.yml.
// Run: node --test tests/release.test.mjs
//
// These prove the local contract: the pack records exact bytes, and the
// publish path refuses tampered bytes, stored npm tokens, or a pinned
// registry before it could reach a registry. The OIDC publish itself only
// runs in GitHub Actions and is proven by the first approved release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/release-npm.mjs");
const workflow = readFileSync(join(root, ".github/workflows/publish.yml"), "utf8");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const REPO = "butshouldwe/oxlint-config";

function run(args, env = {}) {
  const base = { ...process.env };
  for (const key of ["RELEASE_MANIFEST", "GITHUB_ACTIONS", "NODE_AUTH_TOKEN", "NPM_TOKEN"])
    delete base[key];
  return spawnSync("node", [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...base, ...env },
    timeout: 120000,
  });
}

function scratch() {
  return mkdtempSync(join(tmpdir(), "oxlint-release-"));
}

// The first ACTIVE line whose key is `key`; a commented-out line never counts.
function activeLine(text, key) {
  return text
    .split("\n")
    .find((line) => line.trimStart().startsWith(key) && !line.trimStart().startsWith("#"));
}

function hasNpmrc(dir) {
  return readdirSync(dir).includes(".npmrc");
}

function pack(dir) {
  const out = run(["pack", dir, "--repository", REPO, "."]);
  assert.equal(out.status, 0, out.stderr);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  return manifest;
}

test("pack records one tarball with matching sha256 and integrity", () => {
  assert.equal(pkg.publishConfig?.access, "public");
  assert.equal(pkg.publishConfig?.registry, undefined, "publishConfig must not pin a registry");
  assert.equal(pkg.repository?.url, `git+https://github.com/${REPO}.git`);
  const dir = scratch();
  const manifest = pack(dir);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].name, pkg.name);
  assert.equal(manifest[0].version, pkg.version);
  const bytes = readFileSync(join(dir, manifest[0].file));
  assert.equal(
    "sha256-" + createHash("sha256").update(bytes).digest("hex"),
    "sha256-" + manifest[0].sha256,
  );
  assert.equal(
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    manifest[0].integrity,
  );
  execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir, stdio: "pipe" });
  const packed = JSON.parse(
    execFileSync("tar", ["-xOf", join(dir, manifest[0].file), "package/package.json"], {
      encoding: "utf8",
    }),
  );
  assert.equal(packed.version, pkg.version);
});

test("publish refuses a tampered tarball", () => {
  const dir = scratch();
  const [entry] = pack(dir);
  const file = join(dir, entry.file);
  const bytes = readFileSync(file);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(file, bytes);
  const out = run(["publish", dir], { RELEASE_MANIFEST: JSON.stringify([entry]) });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /sha256 mismatch|integrity mismatch/);
});

test("publish refuses a stored npm token", () => {
  const dir = scratch();
  const [entry] = pack(dir);
  const out = run(["publish", dir], {
    RELEASE_MANIFEST: JSON.stringify([entry]),
    NODE_AUTH_TOKEN: "planted",
  });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /stored npm token forbidden/);
});

test("publish refuses a missing manifest", () => {
  const dir = scratch();
  pack(dir);
  const out = run(["publish", dir]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /RELEASE_MANIFEST is required/);
});

test("pack refuses a pinned publish registry", () => {
  const dir = scratch();
  const fixture = scratch();
  const pinned = {
    ...pkg,
    publishConfig: { access: "public", registry: "https://example.invalid/" },
  };
  writeFileSync(join(fixture, "package.json"), JSON.stringify(pinned, null, 2) + "\n");
  writeFileSync(join(fixture, "index.js"), "export {};\n");
  writeFileSync(join(fixture, "README.md"), "# fixture\n");
  writeFileSync(join(fixture, "LICENSE"), "MIT\n");
  const out = run(["pack", dir, "--repository", REPO, fixture]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /pins a publish registry/);
});

test("workflow: build has no OIDC, publish is gated and environment-bound", () => {
  const [beforePublish, publishJob] = workflow.split("\n  publish:");
  assert.ok(publishJob, "publish job exists");
  assert.doesNotMatch(beforePublish, /id-token:\s*write/, "build job must not hold OIDC");
  assert.match(publishJob, /environment: npm-release/);
  assert.match(publishJob, /id-token: write/);
  const condition = activeLine(publishJob, "if:");
  assert.ok(condition, "the publish job must carry an active if: line");
  assert.match(condition, /!inputs\.dry_run && github\.ref == 'refs\/heads\/main'/);
  assert.equal(
    activeLine(publishJob.replace(/^(\s{4}if:.*)$/m, "#$1"), "if:"),
    undefined,
    "a commented-out if: must not satisfy the check",
  );
  assert.doesNotMatch(
    workflow,
    /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./,
    "no npm write token in the workflow",
  );
  assert.match(
    workflow,
    /dry_run:\n\s+description: ["']Pack and inspect without publishing["']\n\s+type: boolean\n\s+default: true/,
  );
  assert.doesNotMatch(workflow, /uses:\s+\S+@(v\d+|main|master)\b/, "actions are pinned by SHA");
  assert.ok(!hasNpmrc(root), "the package root must not carry a .npmrc");
  const planted = scratch();
  writeFileSync(join(planted, ".npmrc"), "");
  assert.ok(hasNpmrc(planted), "the .npmrc check detects a planted file");
});

test("the npm helper pins empty user and global configs and runs from the release dir", () => {
  const source = readFileSync(join(root, "scripts/release-npm.mjs"), "utf8");
  assert.match(
    source,
    /"--userconfig", EMPTY_NPM_FILES\[0\], "--globalconfig", EMPTY_NPM_FILES\[1\]/,
  );
  assert.match(source, /process\.chdir\(dir\)/, "publish runs from the release directory");
});
