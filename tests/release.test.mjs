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
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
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
  assert.match(out.stderr, /stored npm credential forbidden/);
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

function fixture() {
  const dir = scratch();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const file = "butshouldwe-oxlint-config-9.9.9.tgz";
  const stage = join(dir, "stage");
  mkdirSync(join(stage, "package"), { recursive: true });
  writeFileSync(
    join(stage, "package", "package.json"),
    JSON.stringify({ name: "@butshouldwe/oxlint-config", version: "9.9.9" }),
  );
  execFileSync("tar", ["-czf", join(dir, file), "-C", stage, "package"], { stdio: "pipe" });
  const bytes = readFileSync(join(dir, file));
  const entry = [
    {
      name: "@butshouldwe/oxlint-config",
      version: "9.9.9",
      file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    },
  ];
  return { dir, bin, entry };
}

function stub(bin, body) {
  writeFileSync(
    join(bin, "npm"),
    `#!/usr/bin/env bash
verb=""
for a in "$@"; do case "$a" in view|publish|--version) verb="$a"; break;; esac; done
case "$verb" in
  --version) echo "11.6.0"; exit 0;;
  view) echo '{"error":{"code":"E404"}}'; exit 1;;
esac
${body}
exit 1
`,
  );
  chmodSync(join(bin, "npm"), 0o755);
}

// The stub prints an npm --json error object plus, next to it, every
// credential shape the reviews found. Only parsed fields may print.
const LEAKY = [
  'echo \'{"error":{"code":"E403","errno":403,"syscall":"publish","statusCode":403}}\' >&1',
  'echo \'npm error "//registry.npmjs.org/:_authToken": "QUOTED_SECRET_1"\' >&2',
  "echo 'npm error //registry.npmjs.org/:_authToken=MULTILINE_LABEL' >&2",
  "echo 'MULTILINE_SECRET_2' >&1",
  "echo 'npm error NPM_TOKEN=\"TOKEN_SECRET_3\"' >&2",
  "echo 'npm error 403 403 Forbidden - GET https://registry.npmjs.org/x' >&2",
  "echo 'npm error Authorization: Bearer \"BEARER_SECRET_5\"' >&2",
  "echo 'npm error --otp=  OTP_SECRET_6' >&2",
].join("\n");

test("a failed publish reports parsed fields and never its text", () => {
  const { dir, bin, entry } = fixture();
  stub(bin, LEAKY);
  const result = run(["publish", dir], {
    PATH: `${bin}:${process.env.PATH}`,
    RELEASE_MANIFEST: JSON.stringify(entry),
  });
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1);
  assert.match(out, /code=E403/, "the code is reported");
  assert.match(out, /statusCode=403/, "the status is reported");
  for (const secret of [
    "QUOTED_SECRET_1",
    "MULTILINE_SECRET_2",
    "TOKEN_SECRET_3",
    "PW_SHORT",
    "BEARER_SECRET_5",
    "OTP_SECRET_6",
  ])
    assert.doesNotMatch(out, new RegExp(secret), `${secret} never prints`);
  assert.doesNotMatch(out, /Forbidden - GET/, "no prose is printed");
});

test("an unparseable npm failure reports no text at all", () => {
  const { dir, bin, entry } = fixture();
  stub(bin, "echo 'npm error _authToken=<value> with prose' >&2");
  const result = run(["publish", dir], {
    PATH: `${bin}:${process.env.PATH}`,
    RELEASE_MANIFEST: JSON.stringify(entry),
  });
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1);
  assert.match(out, /without a structured error object/);
  assert.doesNotMatch(out, /PLAIN_SECRET_11|with prose/);
});

test("an invalid manifest reports no payload text", () => {
  const dir = scratch();
  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, '{"name":"@butshouldwe/oxlint-config","token":"MANIFEST_SECRET_12"');
  const result = run(["publish", dir], { RELEASE_MANIFEST: manifest });
  const out = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1);
  assert.match(out, /not valid JSON/);
  assert.doesNotMatch(out, /MANIFEST_SECRET_12/);
});

test("scoped username, password and basic-auth settings are refused like tokens", () => {
  const { dir, bin, entry } = fixture();
  stub(bin, 'echo \'{"error":{"code":"E403"}}\' >&1');
  for (const key of [
    "NPM_CONFIG_//registry.npmjs.org/:_auth",
    "NPM_CONFIG_//registry.npmjs.org/:_password",
    "NPM_CONFIG_//registry.npmjs.org/:_username",
  ]) {
    const refused = run(["publish", dir], {
      PATH: `${bin}:${process.env.PATH}`,
      RELEASE_MANIFEST: JSON.stringify(entry),
      [key]: "credential",
    });
    assert.equal(refused.status, 1, `${key} is refused`);
    assert.match(`${refused.stdout}${refused.stderr}`, /stored npm credential forbidden/);
  }
  const allowed = run(["publish", dir], {
    PATH: `${bin}:${process.env.PATH}`,
    RELEASE_MANIFEST: JSON.stringify(entry),
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GIT_AUTHOR_NAME: "Chief",
  });
  assert.doesNotMatch(`${allowed.stdout}${allowed.stderr}`, /stored npm credential forbidden/);
});
