import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cases = [
  [
    "index.js",
    "correctness, antipattern, effectNative, antiSlop",
    "",
    "README consumer resolves like the baseline plus the four landmines rules",
  ],
  [
    "index.js",
    "correctness, antipattern, effectNative, antiSlop",
    "correctness, antipattern, effectNative",
    "real lint inherits JS plugin severity, spacing override and type checking",
  ],
  [
    "index.js",
    '"anti-slop/require-readable-spacing": "off"',
    '"anti-slop/require-readable-spacing": "error"',
    "real lint inherits JS plugin severity, spacing override and type checking",
  ],
  [
    "index.js",
    "correctness, antipattern, effectNative, antiSlop",
    "antiSlop",
    "README consumer resolves like the baseline plus the four landmines rules",
  ],
  [
    "README.md",
    'suspicious: "error"',
    'suspicious: "warn"',
    "README consumer resolves like the baseline plus the four landmines rules",
  ],
  [
    "README.md",
    "typeAware: true",
    "typeAware: false",
    "README consumer resolves like the baseline plus the four landmines rules",
  ],
  [
    "README.md",
    "typeCheck: true",
    "typeCheck: false",
    "real lint inherits JS plugin severity, spacing override and type checking",
  ],
  [
    "package.json",
    '"peerDependencies": {\n    "@effect/tsgo": "0.79.0",\n    "oxlint": "1.98.0"',
    '"peerDependencies": {\n    "@effect/tsgo": "0.79.0",\n    "oxlint": "^1.98.0"',
    "toolchain peers and upstream oracle stay pinned",
  ],
  ...["oxlint-tsgolint", "tsrs"].map((backend) => [
    "package.json",
    `"${backend}": {\n      "optional": true`,
    `"${backend}": {\n      "optional": false`,
    "either type-aware backend can be left out of a consumer install",
  ]),
  [
    "README.md",
    "pnpm exec effect-tsgo patch --oxlint --tsrs",
    "pnpm exec effect-tsgo patch --oxlint",
    "README installs pin the manifest versions and exactly one backend each",
  ],
  ...["oxlint-tsgolint@7.1.2000", "tsrs@7.1.0"].map((backend) => [
    "README.md",
    `${backend} ultracite@8.0.1 typescript@7.0.2`,
    `${backend} ultracite@8.0.1`,
    "README installs pin the manifest versions and exactly one backend each",
  ]),
  ...["oxlint-tsgolint", "tsrs"].map((backend) => [
    "package.json",
    '  "peerDependencies": {',
    `  "optionalDependencies": { "${backend}": "0.0.0" },\n  "peerDependencies": {`,
    "either type-aware backend can be left out of a consumer install",
  ]),
  [
    "index.js",
    '"anti-slop/no-module-mocking": "error"',
    '"anti-slop/no-module-mocking": "off"',
    "module mocking is an error in .ts and .tsx tests; other vi calls are not",
  ],
  [
    "index.js",
    '    "anti-slop/no-module-mocking": "error",\n',
    "",
    "shared preset pins the module-mocking ban at error",
  ],
  ["README.md", " or `vi.importMock`.", ".", "README blind spots match what the rule cannot see"],
  // The next two mutate the pinned upstream rule to prove the fixtures see
  // over-reporting (negative controls) and vitest import resolution.
  [
    "node_modules/ultracite/config/oxlint/anti-slop/plugin.mjs",
    "function isTestFrameworkObject(sourceCode, expression) {",
    "function isTestFrameworkObject(sourceCode, expression) {\n  return true;",
    "negative control: a test file with no module mocking gets no ban report",
  ],
  [
    "node_modules/ultracite/config/oxlint/anti-slop/plugin.mjs",
    'return source === "vitest" && name === "vi"',
    'return source === "vitest" && name === "never"',
    "module mocking is an error in .ts and .tsx tests; other vi calls are not",
  ],
  [
    "tests/fixtures/baseline.config.ts",
    "// Strict oxlint preset:",
    "// Changed oxlint preset:",
    "toolchain peers and upstream oracle stay pinned",
  ],
];

function suite() {
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "tests/inheritance.test.mjs",
      "tests/module-mocking.test.mjs",
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function green() {
  const result = suite();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /# pass 10\n/);
}

// pnpm hardlinks node_modules files to its global store, so an in-place write
// would mutate every project on the host. Replace the directory entry instead
// and prove the original inode was left alone.
function replace(path, bytes) {
  const original = statSync(path).ino;
  const temporary = `${path}.falsify-${process.pid}`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, path);
  assert.notEqual(statSync(path).ino, original, `${path} must not be written in place`);
}

// Apply one mutant, run the check, and put the file back however the run ends.
function withMutation(path, bytes, run) {
  const snapshot = readFileSync(path);
  try {
    replace(path, bytes);
    return run();
  } finally {
    replace(path, snapshot);
    assert.deepEqual(readFileSync(path), snapshot);
  }
}

// A mutant is detected when the run exits 1 and names the test that caught it.
function assertCaught(result, name) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const failures = result.stdout.split("\n").filter((line) => /^not ok \d+ - /.test(line));
  assert.ok(
    failures.some((line) => line.endsWith(name)),
    result.stdout,
  );
}

// The three scoped isolation rules are load-bearing too: drop one from the
// preset's `overrides` entry and the test that reports its shapes must fail.
const isolationTest = "isolation rules report each documented test-file shape and accept the rest";
const scopeTest = "the isolation override keeps a consumer's source clean";
const readmeTableTest = "the README table names every isolation fixture with its rule and verdict";

function isolationSuite(pattern) {
  return spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", `--test-name-pattern=${pattern}`, "tests/landmines.test.mjs"],
    { cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
}

function isolationGreen(name) {
  const result = isolationSuite(name);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

// `--red` runs the scope mutant alone and exits with the mutated suite's
// status, so a reviewer can watch the guard fail. The tree is restored first.
if (process.argv.includes("--red")) {
  const path = join(root, "index.js");
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.indexOf("  overrides: [");
  assert.notEqual(start, -1, "index.js has no overrides entry");
  let end = start + 1;
  while (end < lines.length && lines[end] !== "  ],") end += 1;
  assert.ok(end < lines.length, "the overrides entry is unterminated");
  const broken = [...lines.slice(0, start), ...lines.slice(end + 1)].join("\n");
  const result = withMutation(path, broken, () => isolationSuite(scopeTest));
  writeSync(1, result.stdout);
  writeSync(2, result.stderr);
  process.exitCode = result.status;
  process.exit();
}

green();
for (const [relative, before, after, name] of cases) {
  const path = join(root, relative);
  const source = readFileSync(path, "utf8");
  assert.equal(source.split(before).length, 2, `mutation anchor must be unique: ${relative}`);
  assertCaught(
    withMutation(path, source.replace(before, after), () => suite()),
    name,
  );
  console.log(`DETECTED ${relative}: ${before} -> ${after || "(removed)"}`);
  console.log(`  caught by: ${name}`);
  green();
}
console.log(`PASS: ${cases.length} mutations detected; restored baseline passes after each`);

const baseline = isolationSuite(isolationTest);
assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);

for (const rule of [
  "landmines/no-elapsed-time-bound",
  "landmines/no-imported-mutation",
  "landmines/no-shared-signal",
]) {
  const path = join(root, "index.js");
  const source = readFileSync(path, "utf8");
  const anchor = `        "${rule}": "error",\n`;
  assert.equal(source.split(anchor).length, 2, `mutation anchor must be unique: ${rule}`);
  assertCaught(
    withMutation(path, source.replace(anchor, ""), () => isolationSuite(isolationTest)),
    isolationTest,
  );
  console.log(`DETECTED index.js: ${rule} -> (removed from the overrides entry)`);
  console.log(`  caught by: ${isolationTest}`);
  isolationGreen(isolationTest);
}
console.log("PASS: 3 isolation mutations detected; restored baseline passes after each");

// Deleting one documented example turns the README-table test red from either
// side: a row lives in the README table and in a fixture here, and the test
// compares the two lists.
function deleteLine(relative, prefix) {
  const path = join(root, relative);
  const lines = readFileSync(path, "utf8").split("\n");
  const kept = lines.filter((line) => !line.startsWith(prefix));
  assert.equal(lines.length - kept.length, 1, `line anchor must match once: ${prefix}`);
  assertCaught(
    withMutation(path, kept.join("\n"), () => isolationSuite(readmeTableTest)),
    readmeTableTest,
  );
  console.log(`DETECTED ${relative}: ${prefix} -> (line removed)`);
  console.log(`  caught by: ${readmeTableTest}`);
  isolationGreen(readmeTableTest);
}

for (const [relative, prefix] of [
  ["README.md", "| `mutation-delete`"],
  ["tests/landmines.test.mjs", '        ["mutation-delete",'],
]) {
  deleteLine(relative, prefix);
}
console.log("PASS: 2 documented-example deletions detected; restored baseline passes after each");
