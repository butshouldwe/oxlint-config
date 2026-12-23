# @butshouldwe/oxlint-config

Shared strict oxlint layer: Effect correctness,
antipattern and effectNative presets, then Ultracite anti-slop 8.0.1.
The spacing rule stays off because oxfmt owns layout.
Seven rules from `@interfere/landmines` 0.3.1 guard test sleeps and signals;
three of them run in test files only.

## Install

Install from npm with the pinned peer toolchain. Type-aware rules need one
backend: `oxlint-tsgolint` or `tsrs`. Both are optional peers, so pnpm does
not add the one you leave out. Install exactly one.

With `oxlint-tsgolint`:

```sh
pnpm add -D @butshouldwe/oxlint-config@0.6.0 @effect/tsgo@0.79.0 \
  oxlint@1.98.0 oxlint-tsgolint@7.1.2000 ultracite@8.0.1 typescript@7.0.2
pnpm exec effect-tsgo patch --oxlint
```

With `tsrs`:

```sh
pnpm add -D @butshouldwe/oxlint-config@0.6.0 @effect/tsgo@0.79.0 \
  oxlint@1.98.0 tsrs@7.1.0 ultracite@8.0.1 typescript@7.0.2
pnpm exec effect-tsgo patch --oxlint --tsrs
```

The patch command needs native TypeScript 7 and exits 1 without it. To keep
TypeScript 6 as `typescript`, replace `typescript@7.0.2` in the install with
`@typescript/native@npm:typescript@7.0.2`.

When both backends are installed, oxlint runs `tsrs`. If the patch command then lacks
`--tsrs`, every lint fails with `unknown rule: effecttsgo/...`. To change
backends, remove the old package and change the patch command together.

If `tsconfig.json` lists the `@effect/language-service` plugin, lint with `tsrs`
also reports that plugin's `error` and `warning` diagnostics, each at its own
severity. Only an `error` fails lint, unless you use `--deny-warnings` or exceed
`--max-warnings`. `floatingEffect` is an `error` by default, so a move to `tsrs`
can turn a passing lint red. `oxlint-tsgolint` does not report the plugin's
diagnostics.

If you use neither flag, set each diagnostic that fails to `warning` to pass lint
again. With either flag that `warning` still counts, so fix the code instead. By
default the Effect-patched `tsc` fails on a `warning` too:

```json
{
  "name": "@effect/language-service",
  "diagnosticSeverity": { "floatingEffect": "warning" }
}
```

With `ignoreEffectWarningsInTscExitCode: true` in the plugin entry, Effect warnings
still print but no longer fail that `tsc`, so you lose the check.

`"diagnostics": false` in the plugin entry removes the plugin's diagnostics from
lint and from that `tsc`. The Effect lint rules report either way.

Keep your backend's `effect-tsgo patch` command in the consumer's prepare script.
The Effect rules need those patched binaries. This package does not patch
the consumer through an install hook. Commit the updated lockfile, then
verify installation with `pnpm install --frozen-lockfile`.

## Required consumer config

Use this object import in `oxlint.config.ts`, not a file path in `extends`:

```ts
import shared from "@butshouldwe/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [shared],
  plugins: [],
  categories: {
    correctness: "error",
    suspicious: "error",
    perf: "error",
    style: "off",
  },
  options: {
    typeAware: true,
    typeCheck: true,
  },
  ignorePatterns: [
    "**/dist",
    "**/node_modules",
    "**/.agents/**",
    "**/.claude/**",
    "**/.agents/skills",
    "**/.claude/skills",
  ],
});
```

Categories and options are required at the root, not hidden in `extends`.
Ignores belong to each consumer.
`plugins: []` prevents oxlint from adding root defaults back during inheritance.
Effect rules keep their existing warning severities. Other enabled categories
use errors. This package does not add Ultracite core, Vitest or style presets.

## Module mocking ban

The preset bans `vi.mock` and `vi.doMock`.
Fake the boundary through its real interface instead. The preset pins
Ultracite's `anti-slop/no-module-mocking` rule at error. It reports:

- `vi.mock`, `vi.doMock` and `vi.unstable_mockModule`, also as `vi?.mock`,
  `vi.mock?.()` and `vi["mock"]`;
- an aliased import such as `import { vi as v } from "vitest"`;
- `jest.mock` from the global or `@jest/globals`.

It does not report `vi.fn`, `vi.spyOn`, `vi.useFakeTimers` or a local `mock`
method. It also cannot see a destructured `const { mock } = vi`, a rebound
`const v = vi`, a template-literal key, `globalThis.vi.mock` or `vi.importMock`.
The diagnostic text is Ultracite's and names the alternative: dependency
injection through a real interface. `tests/module-mocking.test.mjs` proves
the rule fires on `.ts` and `.tsx` test files through the real CLI.

## Sleep and signal guards

The preset turns on four rules from `@interfere/landmines` 0.3.1 at error.
The package installs with this one; a consumer adds nothing.

| Rule                           | Reports                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `landmines/no-fixed-sleep`     | an awaited real-time sleep in a test or hook body, at a same-file helper's call site, or in a block-body or `function` timer callback                |
| `landmines/no-unsignaled-poll` | `expect.poll` or `vi.waitFor`/`vi.waitUntil` on a request recorder or spy; a negated `expect.poll` chain; a test loop awaited until a clock deadline |
| `landmines/strict-msw`         | an MSW server or worker started without every inline unhandled option set to `"error"` or a function                                                 |
| `landmines/package-exports`    | a `package.json` export such as `"./*": "./src/*.ts"`                                                                                                |

A sleep is `await new Promise((resolve) => setTimeout(resolve, ms))`, a named,
namespace or renamed import of `node:timers/promises`, the global
`scheduler.wait` or `Bun.sleep`. Playwright's `waitForTimeout` and
`waitForLoadState("networkidle")` report too. Await the operation or an event,
or move time with `vi.useFakeTimers()`.

The sleep rule does not report:

- a test or hook under another name, such as `import { test as check }` or
  `vt.test` from a namespace import;
- a sleep inside a helper function imported from another file;
- any file that calls `vi.useFakeTimers()` or `jest.useFakeTimers()`, real
  sleeps included.

The pinned version also has these limits:

- The sleep rule knows a fake clock only as `vi.useFakeTimers()` or
  `jest.useFakeTimers()`. With `import { vi as clock }` it reports a sleep
  that the fake clock moves.
- The MSW rule reads only an object written in the start call. It accepts any
  function value, a callback that does nothing included. It accepts
  `{ onUnhandledFrame: "error" }` alone, whatever the msw major. It reports
  options passed in a variable, although both are strict. It does not report
  a later spread that replaces the option. It does not see a start on a
  server or worker imported from another file.

The plugin carries 34 rules; every other one stays off. `no-test-doubles`
bans fakes the fleet test policy allows, `no-flake-masking` bans every raised
timeout, and the comment, return-type, file-layout and cold-start rules are
outside the preset's seven.
`tests/landmines.test.mjs` proves each pinned rule through the real CLI and
fails when a blind spot closes or another landmines rule turns on.

To keep existing sleeps in a file, restate the rule in the consumer config
with a path and a count. The rule then fails when the count drops:

```jsonc
"landmines/no-fixed-sleep": ["error", { "allow": { "test/slow.test.ts": 2 } }]
```

The path matches the end of a file path, so `test/slow.test.ts` also covers
`pkg/test/slow.test.ts`. Write a path that names one file in the repo. The
poll rule and the MSW rule take the same option with the same matching.

## Test-isolation guards

Three more `@interfere/landmines` 0.3.1 rules run in test files only, through
one `overrides` entry in `index.js`: a test outcome must not depend on how busy
the host was. The preset turns them on for `*.test.*`, `*.spec.*`, `*.e2e.*`,
`*.fixture.*` and `*.test-utils.*` names. A file with any other name is not
checked by this preset, whatever directory it sits in: `src/production.ts` and
`tests/production.ts` keep a module-scope `AbortSignal.timeout` and a
module-scope `AbortController` beside a local `test` predicate
(`source-deadline`, `source-controller`, `directory-deadline`,
`directory-controller`).

`--print-config` prints the override but does not resolve it into `rules`, so
these rows are proved by linting, not by printing the config. Each row is a fixture in
`tests/landmines.test.mjs`, and that test fails when a row here and its fixture
disagree. For anything else the rules do, read the
[upstream rule table](https://github.com/interfere-inc/landmines#rules).

| Fixture                   | Rule                              | Shape                                                                                              | Verdict |
| ------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- | ------- |
| `elapsed-bound`           | `landmines/no-elapsed-time-bound` | `expect(Date.now() - start).toBeLessThan(100)`                                                     | reports |
| `elapsed-or-equal`        | `landmines/no-elapsed-time-bound` | the same with `performance.now()` and `toBeLessThanOrEqual`                                        | reports |
| `elapsed-alias`           | `landmines/no-elapsed-time-bound` | `const elapsed = Date.now() - start; expect(elapsed).toBeLessThan(100)`                            | reports |
| `elapsed-negated`         | `landmines/no-elapsed-time-bound` | `expect(Date.now() - start).not.toBeGreaterThan(100)`                                              | reports |
| `elapsed-difference`      | `landmines/no-elapsed-time-bound` | `expect(Date.now() - start).toBe(0)`: the matcher is not a bound                                   | accepts |
| `elapsed-reading`         | `landmines/no-elapsed-time-bound` | `expect(Date.now()).toBeLessThan(100)`: there is no difference                                     | accepts |
| `elapsed-fake-timers`     | `landmines/no-elapsed-time-bound` | `vi.useFakeTimers()` in the same test                                                              | accepts |
| `elapsed-sibling`         | `landmines/no-elapsed-time-bound` | a real-clock bound in the next test, after another test moved a fake clock                         | reports |
| `elapsed-other-name`      | `landmines/no-elapsed-time-bound` | the same bound in an `*.fixture.*` file                                                            | accepts |
| `mutation-assign`         | `landmines/no-imported-mutation`  | `env.X = "1"` on an imported object                                                                | reports |
| `mutation-nested`         | `landmines/no-imported-mutation`  | `env.nested.Y = "2"`                                                                               | reports |
| `mutation-object-assign`  | `landmines/no-imported-mutation`  | `Object.assign(env, { X: "1" })`                                                                   | reports |
| `mutation-define`         | `landmines/no-imported-mutation`  | `Object.defineProperty(config, "flag", …)`                                                         | reports |
| `mutation-reflect-delete` | `landmines/no-imported-mutation`  | `Reflect.deleteProperty(config, "flag")`                                                           | reports |
| `mutation-delete`         | `landmines/no-imported-mutation`  | `delete config.flag`                                                                               | reports |
| `mutation-local`          | `landmines/no-imported-mutation`  | `local.X = "1"` on an object declared in the test                                                  | accepts |
| `mutation-read`           | `landmines/no-imported-mutation`  | `expect(env.X).toBe("1")`                                                                          | accepts |
| `mutation-other-name`     | `landmines/no-imported-mutation`  | the same assignment in an `*.e2e.*` file                                                           | accepts |
| `signal-timeout`          | `landmines/no-shared-signal`      | `const deadline = AbortSignal.timeout(500)` at module scope                                        | reports |
| `signal-controller`       | `landmines/no-shared-signal`      | `const controller = new AbortController()` at module scope, in a file that calls `test`            | reports |
| `signal-suite-timeout`    | `landmines/no-shared-signal`      | an `AbortSignal.timeout` stored in a `describe` body                                               | reports |
| `signal-suite-controller` | `landmines/no-shared-signal`      | a `new AbortController()` stored in a `describe` body                                              | reports |
| `signal-in-test`          | `landmines/no-shared-signal`      | a signal and a controller created inside a `test`                                                  | accepts |
| `signal-in-hook`          | `landmines/no-shared-signal`      | a controller created in a `beforeEach`                                                             | accepts |
| `signal-untested`         | `landmines/no-shared-signal`      | a module-scope controller in a file with no `test` or `it` call                                    | accepts |
| `source-deadline`         | `landmines/no-shared-signal`      | `export const deadline = AbortSignal.timeout(500)` in `src/production.ts`                          | accepts |
| `source-controller`       | `landmines/no-shared-signal`      | `const controller = new AbortController()` beside a local `test` predicate, in `src/production.ts` | accepts |
| `directory-deadline`      | `landmines/no-shared-signal`      | the same `AbortSignal.timeout` in `tests/production.ts`                                            | accepts |
| `directory-controller`    | `landmines/no-shared-signal`      | the same controller in `tests/production.ts`                                                       | accepts |
| `allow-top-level`         | `landmines/no-imported-mutation`  | an `allow` map in the top-level `rules` of the consumer config                                     | reports |
| `allow-override`          | `landmines/no-imported-mutation`  | the same `allow` map in the consumer's own `overrides` entry                                       | accepts |

`landmines/no-imported-mutation` and `landmines/no-shared-signal` take the
same `allow` map as the sleep rule. Put it in the consumer's own `overrides`
entry, with `files` globs that cover the test files, as `index.js` does:

```jsonc
"overrides": [
  {
    "files": ["**/*.test.ts"],
    "rules": {
      "landmines/no-imported-mutation": [
        "error",
        { "allow": { "test/ledger.test.ts": 4 } }
      ]
    }
  }
]
```

The top-level `rules` form the sleep rule uses does not reach a test file here:
this preset's override is applied after it, so the file reports again.
`landmines/no-elapsed-time-bound` takes no options; fix the elapsed bound at its site.

## Verify

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
```

Tests run this README's config against the original source fixture.
They read the complete `oxlint --print-config` output, all 263 resolved rules
and severities. The four landmines rules are asserted one by one, and the
other 259 must equal the fixture's. `--print-config` prints the test-isolation
override without resolving it, so those three rules are proved by a real lint
run instead. The
Effect rules `promise-all-in-effect` and `promise-race-in-effect` both warn.
Oxlint 1.98 lists `jsPlugins` and the anti-slop rules in that output. Separate
checks still preserve the plugin-bearing layers and compare real lint
diagnostics, including a seeded anti-slop error and a TypeScript compiler error.

The package test runs a real `npm pack` and checks the file allowlist,
MIT metadata, internal references and secrets. It requires Python 3.11+
and gitleaks 8.21.2. Run `bash scripts/install-check-tools.sh` to install
the pinned scanner into `.tools/`, then add `.tools` to your PATH.
Run `pnpm publish:check` for publint and the TypeScript resolution check.
CI verifies but never publishes. Never overwrite a published version.

## Public source export

The public repository is an export of the canonical repository.
`receipts`, `.forgejo` and `.lyra` stay out of that export.
The three scripts `scripts/public_export.py`, `scripts/public-export.sh` and
`scripts/public-export-check.sh` are copies of the local-gates source.
Run `sha256sum --strict -c .public-export-source` to verify their bytes.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks and for how a pull
request lands. Report a suspected vulnerability in private: see
[SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
