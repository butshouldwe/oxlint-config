// Release the exact tarballs inspected by the build job, without npm tokens.
// Adapted from rush/scripts/release-npm.mjs (same contract, single package).
// Node 26, npm >=11.5.1. No third-party imports or package lifecycle scripts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, output, ...args] = process.argv.slice(2);
const registryIndex = args.indexOf("--registry");
// A loopback registry is supported for local refusal probes, never in CI.
const registry = registryIndex < 0 ? "https://registry.npmjs.org/" : args[registryIndex + 1];
const dry = args.includes("--dry-run");
const hash = (bytes, algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding);
const sri = (bytes) => "sha512-" + hash(bytes, "sha512", "base64");
function fail(message) {
  throw new Error(message);
}
// A registry answer that may still change: npm's metadata and tarball CDN
// lag a fresh publish (rush#50). Before publishing it fails closed like any
// error; after publishing it is retried until the bounded wait runs out.
class Pending extends Error {}
function pending(message) {
  throw new Pending(message);
}
// Post-publish wait. Overridable for tests only; the workflow sets neither.
function isBoundedMs(n) {
  return Number.isInteger(n) && n >= 0 && n <= 600000;
}
function timing(name, fallback) {
  const text = process.env[name] ?? "";
  if (text === "") return fallback;
  const n = Number(text);
  if (!isBoundedMs(n)) fail(`${name} must be 0..600000 ms`);
  return n;
}
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message can quote the payload, so it is not passed on.
    return fail("a value is not valid JSON");
  }
}
// npm must not inherit a credential: a user or global config could carry a
// token that would authenticate the metadata reads and mask a failed OIDC
// publish. Empty config files plus a cwd outside any project config keep only
// the OIDC environment in play, and every read-back stays anonymous.
const EMPTY_NPM_CONFIG = mkdtempSync(join(tmpdir(), "release-npm-config-"));
const EMPTY_NPM_FILES = ["userconfig", "globalconfig"].map((name) => {
  const file = join(EMPTY_NPM_CONFIG, name);
  writeFileSync(file, "");
  return file;
});
// A failure is reported as parsed fields, not as text. npm's --json error
// object is machine-readable, so nothing free-form is printed: prose can carry
// a credential and no pattern proves it does not. There is deliberately no raw
// output escape.
// Each field is checked against the shape npm gives it, so the claim is not
// "these fields are credential-free" but "a value of this shape cannot be a
// credential": an error code, an integer, a lowercase operation name.
const FIELD_SHAPES = {
  // npm's own codes all begin with E and are short; a longer run of capitals is
  // not a code.
  code: /^E[A-Z0-9_]{1,21}$/,
  errno: /^-?\d{1,10}$/,
  syscall: /^[a-z][a-z-]{0,19}$/,
  statusCode: /^\d{3}$/,
};
function reportedField(key, value) {
  const text = String(value);
  return FIELD_SHAPES[key].test(text) ? text : "[omitted]";
}
function errorObject(text) {
  const open = text.indexOf("{");
  const close = text.lastIndexOf("}");
  if (open < 0 || close <= open) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(open, close + 1));
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  for (const row of rows)
    if (row && typeof row === "object" && row.error && typeof row.error === "object")
      return row.error;
  return null;
}
function structuredFailure(error) {
  const text = [error.stdout, error.stderr]
    .filter((value) => typeof value === "string" && value.trim())
    .join("\n")
    .trim();
  if (!text) return "npm failed with no output";
  const reported = errorObject(text);
  if (!reported) return "npm failed without a structured error object";
  const fields = Object.keys(FIELD_SHAPES)
    .filter((key) => reported[key] !== undefined)
    .map((key) => `${key}=${reportedField(key, reported[key])}`);
  return fields.length ? `npm failed: ${fields.join(" ")}` : "npm failed with no reported fields";
}
function npm(params, cwd, timeout) {
  try {
    return execFileSync(
      "npm",
      ["--userconfig", EMPTY_NPM_FILES[0], "--globalconfig", EMPTY_NPM_FILES[1], ...params],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout,
      },
    );
  } catch (error) {
    const detail = structuredFailure(error);
    const wrapped = new Error(
      detail ? `npm ${params[0]} failed: ${detail}` : `npm ${params[0]} failed: ${error.message}`,
    );
    // Keep the child's own fields: the E404 detection reads error.stdout.
    wrapped.stdout = error.stdout;
    wrapped.stderr = error.stderr;
    wrapped.status = error.status;
    throw wrapped;
  }
}
function one(value) {
  if (!Array.isArray(value)) return value;
  if (value.length !== 1) fail("expected one registry answer");
  return value[0];
}
const PACKAGE_NAME = /^@butshouldwe\/[a-z0-9-]+$/;
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;
const WORKSPACE_DEP = /^(workspace:|file:|link:)/;
function validateIdentity(p) {
  if (!PACKAGE_NAME.test(p.name)) fail("unexpected package name");
  if (!RELEASE_VERSION.test(p.version)) fail("invalid or prerelease version");
  if (p.private) fail(`${p.name} is private`);
}
// One refusal per check: each stays legible in the fail-closed order and the
// repo's complexity gate keeps its budget.
function noPinnedRegistry(p) {
  if ((p.publishConfig || {}).registry) fail(`${p.name} pins a publish registry`);
}
function publicAccess(p) {
  if ((p.publishConfig || {}).access !== "public") fail(`${p.name} must declare public access`);
}
function repositoryMatch(p, repository) {
  if ((p.repository || {}).url !== `git+https://github.com/${repository}.git`)
    fail(`${p.name} repository mismatch`);
}
function validatePublishConfig(p, repository) {
  noPinnedRegistry(p);
  publicAccess(p);
  repositoryMatch(p, repository);
}
function validateDependencies(p) {
  const kinds = ["dependencies", "optionalDependencies", "peerDependencies"];
  for (const version of kinds.flatMap((kind) => Object.values(p[kind] ?? {}))) {
    if (WORKSPACE_DEP.test(version)) fail(`${p.name}: nonregistry dependency ${version}`);
  }
}
// The refusals keep this order: identity, then publish config, then deps.
function validate(p, repository) {
  validateIdentity(p);
  validatePublishConfig(p, repository);
  validateDependencies(p);
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function errorCode(error) {
  try {
    return json(error.stdout).error?.code;
  } catch {
    return undefined;
  }
}
// Some npm versions print the E404 payload and still exit 0. undefined means
// the answer is not an error payload at all.
function isErrorPayload(dist) {
  return isPlainObject(dist) && "error" in dist;
}
function viewErrorAnswer(dist, spec) {
  if (!isErrorPayload(dist)) return undefined;
  if (dist.error && dist.error.code === "E404") return null;
  pending(`registry state unknown for ${spec}`);
}
// null: the registry says the version is absent. Throws Pending when the
// state is unknown (network error, unparseable or malformed answer).
// {absent: true} only for a registry E404. Any other answer is {dist}, and a
// non-object dist is unknown, checked by the caller.
function readDist(spec, timeout) {
  try {
    return {
      dist: one(
        json(npm(["view", spec, "dist", "--json", "--registry", registry], undefined, timeout)),
      ),
    };
  } catch (error) {
    if (errorCode(error) !== "E404") pending(`registry state unknown for ${spec}`);
    return { absent: true };
  }
}
function view(spec, timeout) {
  const read = readDist(spec, timeout);
  if (read.absent) return null;
  const answer = viewErrorAnswer(read.dist, spec);
  if (answer !== undefined) return answer;
  if (!isPlainObject(read.dist)) pending(`registry state unknown for ${spec}`);
  return read.dist;
}
function sameRegistry(url, base) {
  return (
    url.origin === base.origin &&
    url.pathname.startsWith(base.pathname) &&
    !url.username &&
    !url.password
  );
}
// Final answers first. A version's bytes never change once published, so a
// parseable tarball URL off the publish registry is final, even in an answer
// still missing its integrity (rush#51 Lyra 7239 F1).
function tarballUrl(spec, dist) {
  let url;
  try {
    url = new URL(dist.tarball);
  } catch {
    /* absent or unparseable: incomplete, checked below */
  }
  if (url && !sameRegistry(url, new URL(registry)))
    fail(`${spec} tarball URL is not on the publish registry`);
  return url;
}
// Metadata without a well-formed integrity is incomplete, not wrong: it may
// still fill in (rush#51 Lyra 7235 F1, F2).
function checkIntegrity(entry, dist, spec) {
  if (typeof dist.integrity !== "string" || !dist.integrity)
    pending(`registry state unknown for ${spec} (no integrity)`);
  if (dist.integrity !== entry.integrity) fail(`${spec} registry integrity mismatch`);
}
function checkProvenance(dist, spec, provenance) {
  if (provenance && !dist.attestations?.provenance?.predicateType)
    fail(`${spec} provenance missing`);
}
async function fetchTarball(spec, url, timeout) {
  let response;
  let bytes;
  try {
    response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout) });
    if (response.ok) bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    pending(`${spec} tarball download failed`);
  }
  if (!response.ok) pending(`${spec} tarball not downloadable yet (HTTP ${response.status})`);
  return bytes;
}
async function verify(entry, dist, provenance, timeout = 30000) {
  const spec = `${entry.name}@${entry.version}`;
  if (dist === null) pending(`${spec} not on the registry yet`);
  const url = tarballUrl(spec, dist);
  checkIntegrity(entry, dist, spec);
  if (!url) pending(`registry state unknown for ${spec} (no tarball URL)`);
  checkProvenance(dist, spec, provenance);
  const bytes = await fetchTarball(spec, url, timeout);
  if (sri(bytes) !== entry.integrity) fail(`${spec} downloadable tarball integrity mismatch`);
  console.log(`verified ${spec}`);
}
// After a publish: retry Pending answers with backoff until verified or the
// wait runs out. Any other failure stops at once. A rerun is safe either
// way: a version that becomes visible with the same bytes is skipped.
function remaining(deadline) {
  // Each read gets the time left, at least 1 s, so a hung `npm view` or a
  // slow download cannot hold the job past the bound (Lyra F3, F4).
  return Math.max(1000, deadline - Date.now());
}
async function attemptSettle(entry, spec, deadline) {
  try {
    const value = await verify(
      entry,
      view(spec, remaining(deadline)),
      true,
      Math.min(30000, remaining(deadline)),
    );
    return { ok: true, value };
  } catch (e) {
    if (!(e instanceof Pending)) throw e;
    return { ok: false, reason: e.message };
  }
}
async function settle(entry, { timeout, interval }) {
  const spec = `${entry.name}@${entry.version}`;
  const deadline = Date.now() + timeout;
  let wait = interval;
  for (;;) {
    const outcome = await attemptSettle(entry, spec, deadline);
    if (outcome.ok) return outcome.value;
    if (Date.now() + wait > deadline) {
      fail(
        `${spec} published but not verified within ${timeout / 1000}s (${outcome.reason}); ` +
          "rerun the failed job once npm shows it: same bytes are skipped",
      );
    }
    console.log(`${outcome.reason}; retrying in ${wait / 1000}s`);
    await sleep(wait);
    wait = Math.min(wait * 2, 30000);
  }
}

try {
  if (!output || !["pack", "publish"].includes(mode))
    fail("usage: release-npm.mjs pack|publish <directory>");
  if (process.env.GITHUB_ACTIONS && registry !== "https://registry.npmjs.org/")
    fail("CI requires public npm");
  const dir = resolve(output);
  if (mode === "pack") {
    const i = args.indexOf("--repository");
    if (i !== 0 || !args[1] || args.length < 3)
      fail("pack requires --repository <owner/repo> <packages...>");
    if (existsSync(dir) && readdirSync(dir).length) fail("release directory is not empty");
    mkdirSync(dir, { recursive: true });
    const entries = [];
    for (const pkg of args.slice(2)) {
      const p = json(readFileSync(join(pkg, "package.json"), "utf8"));
      validate(p, args[1]);
      const result = json(
        npm(["pack", "--json", "--ignore-scripts", "--pack-destination", dir], resolve(pkg)),
      );
      // npm 11 returns an array; npm 12 returns a keyed object.
      const info = Array.isArray(result) ? result[0] : Object.values(result)[0];
      const file = basename(info.filename);
      const bytes = readFileSync(join(dir, file));
      entries.push({
        name: p.name,
        version: p.version,
        file,
        sha256: hash(bytes, "sha256", "hex"),
        integrity: sri(bytes),
      });
    }
    const manifest = JSON.stringify(entries);
    writeFileSync(join(dir, "manifest.json"), manifest + "\n");
    writeFileSync(join(dir, "SHA256SUMS"), entries.map((e) => `${e.sha256}  ${e.file}\n`).join(""));
    console.log(manifest);
  } else {
    // Run every npm call from the release directory: a project config in the
    // checkout cannot supply a credential to the publish or the read-back.
    process.chdir(dir);
    // Do not read the downloaded manifest as authority. It comes from a build
    // output bound to this workflow run, not from inside the artifact.
    if (!process.env.RELEASE_MANIFEST) fail("RELEASE_MANIFEST is required");
    const entries = json(process.env.RELEASE_MANIFEST);
    if (!Array.isArray(entries) || !entries.length) fail("empty release manifest");
    for (const e of entries) {
      if (!/^[a-z0-9.-]+\.tgz$/.test(e.file)) fail("invalid manifest file");
      const bytes = readFileSync(join(dir, e.file));
      if (hash(bytes, "sha256", "hex") !== e.sha256) fail(`${e.name}: sha256 mismatch`);
      if (sri(bytes) !== e.integrity) fail(`${e.name}: integrity mismatch`);
      const p = json(
        execFileSync("tar", ["-xOf", join(dir, e.file), "package/package.json"], {
          encoding: "utf8",
        }),
      );
      if (p.name !== e.name || p.version !== e.version)
        fail("tarball package.json disagrees with manifest");
    }
    for (const [key, value] of Object.entries(process.env)) {
      const k = key.toLowerCase();
      // A scoped basic-auth setting authenticates as surely as a token:
      // npm_config_//registry.npmjs.org/:_auth would pass a token-only check.
      // Narrow on purpose: SSH_AUTH_SOCK and GIT_AUTHOR_NAME contain "_auth"
      // in ordinary text and authenticate nothing.
      const forbidden =
        /^(node_auth_token|npm_token|npm_auth_token)$/.test(k) ||
        (k.startsWith("npm_config_") && /(_auth|authtoken|_password|_username)/.test(k)) ||
        /:(_auth|_password|_username)/.test(k);
      if (value && forbidden) fail(`stored npm credential forbidden (${key})`);
    }
    const v = npm(["--version"]).trim().split(".").map(Number);
    if (!(v[0] > 11 || (v[0] === 11 && (v[1] > 5 || (v[1] === 5 && v[2] >= 1)))))
      fail("npm >=11.5.1 required");
    const wait = {
      timeout: timing("RELEASE_VERIFY_TIMEOUT_MS", 300000),
      interval: timing("RELEASE_VERIFY_INTERVAL_MS", 5000),
    };
    let published = 0,
      skipped = 0;
    for (const e of entries) {
      const spec = `${e.name}@${e.version}`;
      if (dry) {
        console.log(
          npm([
            "publish",
            join(dir, e.file),
            "--dry-run",
            "--ignore-scripts",
            "--access",
            "public",
            "--registry",
            registry,
          ]),
        );
        continue;
      }
      const dist = view(spec);
      if (dist) {
        // First interactive publish has no provenance. A skip proves bytes,
        // not OIDC authorization, and makes that limitation visible.
        await verify(e, dist, false);
        console.log(`${spec} already published (same bytes); skipped, OIDC not exercised`);
        skipped++;
        continue;
      }
      npm([
        "publish",
        join(dir, e.file),
        "--json",
        "--ignore-scripts",
        "--access",
        "public",
        "--registry",
        registry,
        "--provenance",
      ]);
      published++;
      await settle(e, wait);
    }
    const summary = `published=${published} skipped=${skipped} dry_run=${dry}\n`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
} catch (e) {
  // A failed publish must stay diagnosable: the first real OIDC failure
  // printed only "npm/tar command failed" and hid its cause. The tail is
  // reported with credential-shaped text removed, because a child's output
  // can echo auth headers.
  // npm failures are already reported through reportedFailure; this path is
  // our own text and tar's own error, neither of which echoes a credential.
  console.error(e && typeof e.message === "string" ? e.message : String(e));
  process.exitCode = 1;
}
