import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import shared from "@butshouldwe/oxlint-config";

// Fleet test policy: no real sleep where a fake clock or an event works.
// @interfere/landmines owns the rules; oxlint 1.98 lists them in
// --print-config, but only a real lint run can prove which of them fire.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const oxlint = join(root, "node_modules/.bin/oxlint");

// R2: consumers read these four diagnostics. Every other landmines rule is off.
const pinned = {
  "landmines/no-fixed-sleep": "landmines(no-fixed-sleep)",
  "landmines/no-unsignaled-poll": "landmines(no-unsignaled-poll)",
  "landmines/strict-msw": "landmines(strict-msw)",
  "landmines/package-exports": "landmines(package-exports)",
};
const sleepCode = pinned["landmines/no-fixed-sleep"];
const pollCode = pinned["landmines/no-unsignaled-poll"];
const mswCode = pinned["landmines/strict-msw"];
const exportsCode = pinned["landmines/package-exports"];

const header = [
  'import { setTimeout as nodeSleep } from "node:timers/promises";',
  'import * as timers from "node:timers/promises";',
  'import { scheduler as later } from "node:timers/promises";',
  'import { beforeEach, expect, test, vi } from "vitest";',
  "declare function operation(): Promise<number>;",
  "declare const emitter: { once(name: string, done: (value: unknown) => void): void };",
  "declare const requests: string[];",
  "declare const page: { waitForTimeout(ms: number): Promise<void>; waitForLoadState(state: string): Promise<void> };",
];

// Each row is one statement on one line; `true` marks a line the rule must report.
const sleeps = [
  [true, 'test("a", async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });'],
  [
    true,
    'test("b", async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); });',
  ],
  [
    true,
    'test("c", async () => { await new Promise<void>((done) => globalThis.setTimeout(() => done(), 50)); });',
  ],
  [true, 'test("d", async () => { await nodeSleep(50); });'],
  [true, 'test("timers", async () => { await timers.setTimeout(50); });'],
  [true, "beforeEach(async () => { await scheduler.wait(10); });"],
  [true, 'test("later", async () => { await later.wait(50); });'],
  [false, 'test("e", async () => { expect(await operation()).toBe(1); });'],
  [
    false,
    'test("f", async () => { await new Promise((resolve) => { emitter.once("done", resolve); }); });',
  ],
  [
    false,
    'test("g", async () => { const timer = setTimeout(() => {}, 10); await operation(); clearTimeout(timer); });',
  ],
  [false, "const helper = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));"],
  [true, 'test("h", async () => { await helper(50); });'],
  [
    true,
    'test("i", async () => { await new Promise<void>((resolve) => setTimeout(function () { resolve(); }, 50)); });',
  ],
  [true, 'test("pw", async () => { await page.waitForTimeout(100); });'],
  [true, 'test("pw-state", async () => { await page.waitForLoadState("networkidle"); });'],
];

function source(rows) {
  return [...header, ...rows.map(([, line]) => line), ""].join("\n");
}

function flaggedLines(rows) {
  return rows.flatMap(([flagged], index) => (flagged ? [header.length + index + 1] : []));
}

// `support` files are written beside the linted files but not linted.
// `configure` edits the README consumer config before the run.
// `base` must name the work directory: a path under `tests/` is a test file to
// the landmines rules, so the scoping fixtures need a directory outside it.
function lint(files, support = {}, configure = (config) => config, base = "tests/.work-") {
  const dir = mkdtempSync(join(root, base));
  try {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const snippet = readme.match(/```ts\n([\s\S]*?)\n```/);
    assert.ok(snippet, "README must include the required consumer config");
    writeFileSync(join(dir, "oxlint.config.ts"), configure(snippet[1]));
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, target: "ESNext", module: "NodeNext", noEmit: true },
        include: Object.keys(files),
      }),
    );
    for (const [name, text] of Object.entries({ ...support, ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    // The work directory is hidden, so name every file explicitly.
    const result = spawnSync(
      oxlint,
      ["--config", "oxlint.config.ts", "--format", "json", ...Object.keys(files)],
      { cwd: dir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    let report;
    try {
      report = JSON.parse(result.stdout);
    } catch {
      throw new assert.AssertionError({
        message: "oxlint did not emit a JSON report",
        actual: result.stdout.slice(0, 200),
      });
    }
    assert.equal(report.number_of_files, Object.keys(files).length, result.stdout);
    return report.diagnostics;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The README wraps its prose; a statement is matched on one line.
function readmeProse() {
  return readFileSync(join(root, "README.md"), "utf8").replaceAll(/\s+/gu, " ");
}

function lines(diagnostics, filename, code, message) {
  return diagnostics
    .filter((d) => d.filename === filename && d.code === code)
    .map((d) => {
      assert.equal(d.severity, "error", `${filename}: ${JSON.stringify(d)}`);
      assert.match(d.message, message);
      return d.labels[0].span.line;
    })
    .toSorted((a, b) => a - b);
}

function landminesCodes(diagnostics) {
  return [
    ...new Set(diagnostics.map((d) => d.code).filter((code) => code.startsWith("landmines("))),
  ];
}

test("shared preset pins four landmines rules at error and enables no other", () => {
  for (const rule of Object.keys(pinned)) {
    assert.equal(shared.rules[rule], "error", rule);
  }
  assert.deepEqual(
    Object.keys(shared.rules)
      .filter((rule) => rule.startsWith("landmines/"))
      .toSorted(),
    Object.keys(pinned).toSorted(),
  );
  assert.deepEqual(
    shared.jsPlugins.map((plugin) => plugin.name),
    ["landmines"],
  );
  for (const plugin of shared.jsPlugins) {
    assert.ok(isAbsolute(plugin.specifier), `${plugin.name} must load from an absolute path`);
    assert.ok(existsSync(plugin.specifier), `${plugin.name} must resolve to an installed file`);
    assert.match(plugin.specifier, /@interfere\/landmines\/dist\/plugin\.mjs$/);
  }
});

test("a fixed real-time sleep in a test or hook is an error; awaited work is not", () => {
  const diagnostics = lint({ "sleep.test.ts": source(sleeps) });
  assert.deepEqual(
    lines(
      diagnostics,
      "sleep.test.ts",
      sleepCode,
      /Replace this (?:fixed sleep with a signal|timed Playwright wait)/,
    ),
    flaggedLines(sleeps),
  );
  assert.deepEqual(landminesCodes(diagnostics), [sleepCode]);
});

test("negative control: a test file with no sleep gets no landmines report", () => {
  const clean = sleeps.filter(([flagged]) => !flagged);
  assert.equal(clean.length, 4, "negative fixture keeps every allowed wait");
  const diagnostics = lint({ "clean.test.ts": source(clean) });
  assert.deepEqual(landminesCodes(diagnostics), []);
});

// The shapes the pinned rule still cannot see, and the visible control around
// them. If a landmines upgrade starts to see one of these, this test fails so
// the README stops understating it.
test("README blind spots match what the sleep rule cannot see", () => {
  const blind = [
    'import { test as check } from "vitest";',
    'import * as vt from "vitest";',
    'check("renamed", async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });',
    'vt.test("namespace", async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });',
  ];
  const readme = readmeProse();
  for (const shape of [
    "a test or hook under another name",
    "a sleep inside a helper function imported from another file",
    "any file that calls `vi.useFakeTimers()`",
    "With `import { vi as clock }` it reports a sleep that the fake clock moves",
  ]) {
    assert.ok(readme.includes(shape), `README must list the blind spot: ${shape}`);
  }
  const visible =
    'test("seen", async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });';
  const diagnostics = lint(
    {
      "blind.test.ts": [...header, ...blind, visible, ""].join("\n"),
      "fake-timers.test.ts": [...header, "vi.useFakeTimers();", visible, ""].join("\n"),
      "renamed-clock.test.ts": [
        'import { test, vi as clock } from "vitest";',
        "clock.useFakeTimers();",
        visible,
        "",
      ].join("\n"),
      "cross-file.test.ts": [
        'import { test } from "vitest";',
        'import { sleep } from "./sleep-helper.js";',
        'test("helpers", async () => { await sleep(50); });',
        "",
      ].join("\n"),
    },
    {
      "sleep-helper.ts":
        "export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));\n",
    },
  );
  assert.deepEqual(
    lines(diagnostics, "blind.test.ts", sleepCode, /fixed sleep/),
    [header.length + blind.length + 1],
    "only the plain sleep after the blind shapes is reported",
  );
  assert.deepEqual(lines(diagnostics, "fake-timers.test.ts", sleepCode, /fixed sleep/), []);
  assert.deepEqual(
    lines(diagnostics, "renamed-clock.test.ts", sleepCode, /fixed sleep/),
    [3],
    "a fake clock under another name does not exempt the file",
  );
  assert.deepEqual(
    lines(diagnostics, "cross-file.test.ts", sleepCode, /fixed sleep/),
    [],
    "a helper imported from another file is not followed",
  );
});

// Each row is one statement on one line; `true` marks a line the rule must report.
// The rows after the third are limits of the pinned rule that the README
// states: strict starts it reports and lenient starts it accepts.
const mswStarts = [
  [true, "server.listen();"],
  [false, 'server.listen({ onUnhandledRequest: "error" });'],
  [true, 'server.listen({ onUnhandledRequest: "warn" });'],
  [false, 'server.listen({ "onUnhandledRequest": "error" });'],
  [false, 'await worker.start({ "onUnhandledRequest": "error" });'],
  [true, "server.listen(strictOptions);"],
  [false, "server.listen({ onUnhandledRequest: () => {} });"],
  [false, "await worker.start({ onUnhandledRequest: () => {} });"],
  [false, 'server.listen({ onUnhandledRequest: "error", ...lenientOptions });'],
  [false, 'server.listen({ onUnhandledFrame: "error" });'],
  [true, 'server.listen({ onUnhandledFrame: "error", onUnhandledRequest: "bypass" });'],
  [true, 'server.listen({ onUnhandledRequest: "bypass", onUnhandledFrame: "error" });'],
];

const polls = [
  [true, 'test("length", async () => { await expect.poll(() => requests.length).toBe(1); });'],
  [
    true,
    'test("waited", async () => { await vi.waitFor(() => expect(spy).toHaveBeenCalled()); });',
  ],
  [true, 'test("polled", async () => { await expect.poll(() => spy).toHaveBeenCalled(); });'],
  [false, 'test("state", async () => { await expect.poll(() => document.title).toBe("ready"); });'],
  [true, 'test("until", async () => { await vi.waitUntil(() => requests.length > 0); });'],
  [true, 'test("negated", async () => { await expect.poll(() => spy).not.toHaveBeenCalled(); });'],
  [
    true,
    'test("loop", async () => { const deadline = Date.now() + 100; while (Date.now() < deadline) { if (spy.callCount > 0) break; await Promise.resolve(); } });',
  ],
];

test("signal guards: a lenient MSW start and a poll on recorder state are errors", () => {
  const mswHeader = [
    'import { setupWorker } from "msw/browser";',
    'import { setupServer } from "msw/node";',
    "const server = setupServer();",
    "const worker = setupWorker();",
    'const strictOptions = { onUnhandledRequest: "error" } as const;',
    'const lenientOptions = { onUnhandledRequest: "bypass" } as const;',
  ];
  const pollHeader = [...header, "declare const spy: () => void;"];
  const reported = (top, rows) =>
    rows.flatMap(([flagged], index) => (flagged ? [top.length + index + 1] : []));
  const text = (top, rows) => [...top, ...rows.map(([, line]) => line), ""].join("\n");
  const readme = readmeProse();
  for (const limit of [
    "any function value, a callback that does nothing included",
    "options passed in a variable, although both are strict",
    "It does not report a later spread that replaces the option",
    "It does not see a start on a server or worker imported from another file",
    'It accepts `{ onUnhandledFrame: "error" }` alone, whatever the msw major',
  ]) {
    assert.ok(readme.includes(limit), `README must state the limit: ${limit}`);
  }
  const diagnostics = lint(
    {
      "network.test.ts": text(mswHeader, mswStarts),
      "poll.test.ts": text(pollHeader, polls),
      "ns.test.ts": [
        'import * as msw from "msw/node";',
        "const nsServer = msw.setupServer();",
        'nsServer.listen({ onUnhandledRequest: "error" });',
        'nsServer.listen({ onUnhandledRequest: "bypass" });',
        "",
      ].join("\n"),
      "imported.test.ts": [
        'import { server } from "./mocks/server";',
        'server.listen({ onUnhandledRequest: "bypass" });',
        "",
      ].join("\n"),
    },
    {
      "mocks/server.ts":
        'import { setupServer } from "msw/node";\nexport const server = setupServer();\n',
    },
  );
  assert.deepEqual(
    lines(diagnostics, "imported.test.ts", mswCode, /./),
    [],
    "the pinned rule does not follow an import to the server",
  );
  assert.deepEqual(
    lines(diagnostics, "network.test.ts", mswCode, /Start MSW with/),
    reported(mswHeader, mswStarts),
  );
  assert.deepEqual(
    lines(diagnostics, "ns.test.ts", mswCode, /Start MSW with/),
    [4],
    "a namespace-imported setupServer is read, and a lenient start through it reports",
  );
  assert.deepEqual(
    lines(diagnostics, "poll.test.ts", pollCode, /Await a signal instead of/),
    reported(pollHeader, polls),
  );
  assert.deepEqual(landminesCodes(diagnostics).toSorted(), [mswCode, pollCode].toSorted());
});

test("package guard: a wildcard source export is an error; a named entrypoint is not", () => {
  // The manifest sits in its own directory: a package.json beside the config
  // would end this repository's self-reference and the config would not load.
  const files = { "pkg/src/client.ts": "export const client = 1;\n" };
  const manifest = (exports) => ({
    "pkg/package.json": JSON.stringify({ name: "fixture", exports }),
  });
  const open = lint(files, manifest({ "./*": "./src/*.ts" }));
  assert.deepEqual(
    lines(open, "pkg/src/client.ts", exportsCode, /Declare explicit entrypoints/),
    [1],
  );
  const named = lint(files, manifest({ "./client": "./src/client.ts" }));
  assert.deepEqual(landminesCodes(named), []);
});

// R2: the README tells a consumer how to keep an existing sleep. The count is
// exact: more sleeps report, and fewer make the allowance itself an error.
test("a consumer allowance covers exactly its count and fails when the file improves", () => {
  const sleep = (name) =>
    `test("${name}", async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });`;
  const file = (count) =>
    [...header, ...Array.from({ length: count }, (_, index) => sleep(`s${index}`)), ""].join("\n");
  const allowTwo = (config) => {
    const anchor = "extends: [shared],";
    assert.equal(config.split(anchor).length, 2, "README config must extend the preset once");
    const rule = '"landmines/no-fixed-sleep": ["error", { allow: { "kept.test.ts": 2 } }]';
    return config.replace(anchor, `${anchor}\n  rules: { ${rule} },`);
  };
  const run = (count) =>
    lint(
      { "kept.test.ts": file(count), "other.test.ts": file(1), "pkg/kept.test.ts": file(2) },
      {},
      allowTwo,
    );
  const exact = run(2);
  assert.deepEqual(lines(exact, "kept.test.ts", sleepCode, /./), []);
  // The README says so: the path matches the end of a file path.
  assert.deepEqual(lines(exact, "pkg/kept.test.ts", sleepCode, /./), []);
  assert.match(
    readmeProse(),
    /The path matches the end of a file path, so `test\/slow\.test\.ts` also covers `pkg\/test\/slow\.test\.ts`/,
  );
  assert.deepEqual(lines(exact, "other.test.ts", sleepCode, /fixed sleep/), [header.length + 1]);
  assert.equal(lines(run(3), "kept.test.ts", sleepCode, /fixed sleep/).length, 3);
  assert.deepEqual(
    lines(run(1), "kept.test.ts", sleepCode, /lower its no-fixed-sleep allowlist/),
    [1],
  );
});

// The one `landmines` plugin holds 34 rules; the preset pins four everywhere
// and three more in test files. The rest report nothing on shapes they would
// flag: fakes the fleet policy allows, retries, raised timeouts and comments.
test("landmines rules the preset leaves off report nothing", () => {
  const off = [
    'import { expect, test, vi } from "vitest";',
    "const stub = vi.fn(() => 1);",
    'vi.stubGlobal("fetch", stub);',
    'test("retried", { retry: 2 }, () => { expect(stub()).toBe(1); });',
    'test("slow", () => { expect(stub()).toBe(1); }, 60_000);',
    "// A plain comment no-comments would flag.",
    "",
  ].join("\n");
  const diagnostics = lint({
    "left-off.test.ts": off,
    "helpers.ts": "export const helper = 1;\n",
    "left-off.spec.ts": 'import { test } from "vitest";\ntest("named", () => {});\n',
  });
  assert.deepEqual(landminesCodes(diagnostics), []);
});

// --- Test-isolation guards: three rules, on in test files only ---

// The preset turns these on through one `overrides` entry, so a consumer's
// source keeps its module-scope signals and controllers. --print-config
// ignores overrides, so only a real lint run proves the scope. Every shape
// below is one row in the README table, and the last test compares the two:
// an example cannot be deleted from one side alone.
const scopedRules = {
  "landmines/no-elapsed-time-bound": "error",
  "landmines/no-imported-mutation": "error",
  "landmines/no-shared-signal": "error",
};
const scopedCode = (rule) => rule.replace("landmines/", "landmines(") + ")";

const support = {
  "state.ts":
    'export const env: { X: string; Y: string; nested: { Y: string } } = { X: "", Y: "", nested: { Y: "" } };\nexport const config: { flag?: boolean } = {};\n',
};

// A module-scope signal and a module-scope controller beside a local `test`
// predicate: the two shapes a consumer's source may keep.
const production = [
  "export const deadline = AbortSignal.timeout(500);",
  "const controller = new AbortController();",
  "const test = (value: number) => value > 0;",
  "export const positive = test(1);",
];

const isolation = {
  "landmines/no-elapsed-time-bound": {
    "elapsed.test.ts": {
      header: ['import { expect, test, vi } from "vitest";'],
      rows: [
        [
          "elapsed-bound",
          true,
          'test("bound", () => { const start = Date.now(); expect(Date.now() - start).toBeLessThan(100); });',
        ],
        [
          "elapsed-or-equal",
          true,
          'test("or-equal", () => { const start = performance.now(); expect(performance.now() - start).toBeLessThanOrEqual(5); });',
        ],
        [
          "elapsed-alias",
          true,
          'test("alias", () => { const start = Date.now(); const elapsed = Date.now() - start; expect(elapsed).toBeLessThan(100); });',
        ],
        [
          "elapsed-negated",
          true,
          'test("negated", () => { const start = Date.now(); expect(Date.now() - start).not.toBeGreaterThan(100); });',
        ],
        [
          "elapsed-difference",
          false,
          'test("difference", () => { const start = Date.now(); expect(Date.now() - start).toBe(0); });',
        ],
        [
          "elapsed-reading",
          false,
          'test("reading", () => { expect(Date.now()).toBeLessThan(100); });',
        ],
        [
          "elapsed-fake-timers",
          false,
          'test("fake", () => { vi.useFakeTimers(); const start = Date.now(); expect(Date.now() - start).toBeLessThan(1); });',
        ],
        [
          "elapsed-sibling",
          true,
          'test("sibling", () => { const start = Date.now(); expect(Date.now() - start).toBeLessThan(1); });',
        ],
      ],
    },
    "elapsed.fixture.ts": {
      header: ['import { expect, test } from "vitest";'],
      rows: [
        [
          "elapsed-other-name",
          false,
          'test("named", () => { const start = Date.now(); expect(Date.now() - start).toBeLessThan(100); });',
        ],
      ],
    },
  },
  "landmines/no-imported-mutation": {
    "mutation.test.ts": {
      header: [
        'import { expect, test } from "vitest";',
        'import { config, env } from "./state.js";',
      ],
      rows: [
        [
          "mutation-assign",
          true,
          'test("assign", () => { env.X = "1"; expect(env.X).toBe("1"); });',
        ],
        [
          "mutation-nested",
          true,
          'test("nested", () => { env.nested.Y = "2"; expect(env.nested.Y).toBe("2"); });',
        ],
        [
          "mutation-object-assign",
          true,
          'test("object-assign", () => { Object.assign(env, { X: "1" }); expect(env.X).toBe("1"); });',
        ],
        [
          "mutation-define",
          true,
          'test("define", () => { Object.defineProperty(config, "flag", { value: true }); });',
        ],
        [
          "mutation-reflect-delete",
          true,
          'test("reflect-delete", () => { Reflect.deleteProperty(config, "flag"); });',
        ],
        ["mutation-delete", true, 'test("delete", () => { delete config.flag; });'],
        [
          "mutation-local",
          false,
          'test("local", () => { const local = { X: "" }; local.X = "1"; expect(local.X).toBe("1"); });',
        ],
        ["mutation-read", false, 'test("read", () => { expect(env.X).toBe("1"); });'],
      ],
    },
    "mutation.e2e.ts": {
      header: ['import { expect, test } from "vitest";', 'import { env } from "./state.js";'],
      rows: [
        [
          "mutation-other-name",
          false,
          'test("e2e", () => { env.X = "1"; expect(env.X).toBe("1"); });',
        ],
      ],
    },
  },
  "landmines/no-shared-signal": {
    "signal.test.ts": {
      header: ['import { beforeEach, describe, expect, test } from "vitest";'],
      rows: [
        ["signal-timeout", true, "const deadline = AbortSignal.timeout(500);"],
        ["signal-controller", true, "const controller = new AbortController();"],
        [
          "signal-suite-timeout",
          true,
          'describe("suite", () => { const suiteDeadline = AbortSignal.timeout(100); expect(suiteDeadline.aborted).toBe(false); });',
        ],
        [
          "signal-suite-controller",
          true,
          'describe("suite-controller", () => { const suiteController = new AbortController(); expect(suiteController.signal.aborted).toBe(false); });',
        ],
        [
          "signal-in-test",
          false,
          'test("fresh", () => { const signal = AbortSignal.timeout(100); const own = new AbortController(); expect(signal.aborted).toBe(false); expect(own.signal.aborted).toBe(false); });',
        ],
        [
          "signal-in-hook",
          false,
          "beforeEach(() => { const perTest = new AbortController(); expect(perTest.signal.aborted).toBe(false); });",
        ],
      ],
    },
    "signal-untested.fixture.ts": {
      header: [],
      rows: [["signal-untested", false, "const untested = new AbortController();"]],
    },
    "src/production.ts": {
      header: [],
      rows: [
        ["source-deadline", false, production[0]],
        ["source-controller", false, production[1]],
      ],
      tail: production.slice(2),
    },
    "tests/production.ts": {
      header: [],
      rows: [
        ["directory-deadline", false, production[0]],
        ["directory-controller", false, production[1]],
      ],
      tail: production.slice(2),
    },
  },
};

function fixtureSource(spec) {
  return [...spec.header, ...spec.rows.map(([, , text]) => text), ...(spec.tail ?? []), ""].join(
    "\n",
  );
}

function expectedLines(spec) {
  return spec.rows.flatMap(([, reported], index) =>
    reported ? [spec.header.length + index + 1] : [],
  );
}

function fixtureFiles() {
  const files = {};
  for (const byFile of Object.values(isolation)) {
    for (const [name, spec] of Object.entries(byFile)) files[name] = fixtureSource(spec);
  }
  return files;
}

// Removing the `overrides` entry means the same rules applied to every linted
// file, so the control below hoists exactly what the preset scopes to the
// README config's top level.
function hoist(config) {
  const anchor = "extends: [shared],";
  assert.equal(config.split(anchor).length, 2, "README config must extend the preset once");
  assert.equal(config.includes("rules:"), false, "README config must not set rules of its own");
  const rules = Object.fromEntries(
    (shared.overrides ?? []).flatMap(({ rules: scoped }) => Object.entries(scoped)),
  );
  return config.replace(anchor, `${anchor}\n  rules: ${JSON.stringify(rules)},`);
}

test("the preset turns the three isolation rules on for test names only", () => {
  const files = ["test", "spec", "e2e", "fixture", "test-utils"].map(
    (name) => `**/*.${name}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`,
  );
  assert.deepEqual(shared.overrides, [{ files, rules: scopedRules }]);
});

// R2: consumers read these diagnostics, so each documented shape is one row.
test("isolation rules report each documented test-file shape and accept the rest", () => {
  const diagnostics = lint(fixtureFiles(), support, (config) => config, ".work-");
  for (const [rule, byFile] of Object.entries(isolation)) {
    for (const [name, spec] of Object.entries(byFile)) {
      assert.deepEqual(
        lines(diagnostics, name, scopedCode(rule), /./),
        expectedLines(spec),
        `${name}: ${rule}`,
      );
    }
  }
  assert.deepEqual(
    landminesCodes(diagnostics).toSorted(),
    Object.keys(scopedRules).map(scopedCode).toSorted(),
  );
});

// The Class B control: identical bytes in `src/` and in `tests/` are clean
// under the preset, and the `tests/` copy reports once the override's rules
// apply everywhere. `no-shared-signal` reads the absolute path, so a checkout
// under a test-named directory makes the rules report on the `src/` copy too;
// the preset's scope is this repository's claim, and the clean run proves it.
test("the isolation override keeps a consumer's source clean", () => {
  const signal = isolation["landmines/no-shared-signal"];
  const files = {
    "src/production.ts": fixtureSource(signal["src/production.ts"]),
    "tests/production.ts": fixtureSource(signal["tests/production.ts"]),
  };
  const clean = lint(files, support, (config) => config, ".work-");
  assert.deepEqual(landminesCodes(clean), []);
  const hoisted = lint(files, support, hoist, ".work-");
  assert.deepEqual(
    lines(hoisted, "tests/production.ts", scopedCode("landmines/no-shared-signal"), /./),
    [1, 2],
    "a tests-directory file reports once the rules apply everywhere",
  );
});

// R2: the census left four mutations in one consumer file. The allow map has
// to sit in the consumer's own overrides entry; a top-level restatement is
// applied before this preset's override, which reports the rows again.
test("an isolation allowlist goes in the consumer's own overrides", () => {
  const file = [
    'import { test } from "vitest";',
    'import { env } from "./state.js";',
    'test("first", () => { env.X = "1"; });',
    'test("second", () => { env.Y = "2"; });',
    "",
  ].join("\n");
  const rule = '"landmines/no-imported-mutation": ["error", { allow: { "allow.test.ts": 2 } }]';
  const addRules = (config) => {
    const anchor = "extends: [shared],";
    assert.equal(config.split(anchor).length, 2, "README config must extend the preset once");
    return config.replace(anchor, `${anchor}\n  rules: { ${rule} },`);
  };
  const addOverrides = (config) => {
    const anchor = "extends: [shared],";
    assert.equal(config.split(anchor).length, 2, "README config must extend the preset once");
    return config.replace(
      anchor,
      `${anchor}\n  overrides: [{ files: ["**/*.test.ts"], rules: { ${rule} } }],`,
    );
  };
  const code = scopedCode("landmines/no-imported-mutation");
  const files = { "allow.test.ts": file };
  assert.deepEqual(
    lines(lint(files, support, addRules, ".work-"), "allow.test.ts", code, /./),
    [3, 4],
  );
  assert.deepEqual(
    lines(lint(files, support, addOverrides, ".work-"), "allow.test.ts", code, /./),
    [],
  );
});

// The README documents the preset by fixture name. Deleting or renaming a row
// in either the README or this file fails here, so no example can go unpinned.
test("the README table names every isolation fixture with its rule and verdict", () => {
  const documented = [];
  for (const [rule, byFile] of Object.entries(isolation)) {
    for (const spec of Object.values(byFile)) {
      for (const [name, reported] of spec.rows) {
        documented.push(`${name} | ${rule} | ${reported ? "reports" : "accepts"}`);
      }
    }
  }
  documented.push(
    "allow-top-level | landmines/no-imported-mutation | reports",
    "allow-override | landmines/no-imported-mutation | accepts",
  );
  const section = readFileSync(join(root, "README.md"), "utf8")
    .split("## Test-isolation guards")[1]
    ?.split("\n## ")[0];
  assert.ok(section, "README must have a Test-isolation guards section");
  const rows = section
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll("`", "")),
    );
  for (const [fixture, , shape] of rows) {
    assert.ok(shape.length > 0, `README row ${fixture} needs a shape`);
  }
  assert.deepEqual(
    rows.map(([fixture, rule, , verdict]) => `${fixture} | ${rule} | ${verdict}`),
    documented,
  );
});
