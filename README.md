# @butshouldwe/oxlint-config

Shared strict oxlint layer: Effect correctness,
antipattern and effectNative presets, then Ultracite anti-slop 8.0.1.
The spacing rule stays off because oxfmt owns layout.
Four rules from `@interfere/landmines` 0.3.1 guard test sleeps and signals.

## Install

Install from npm with the pinned peer toolchain:

```sh
pnpm add -D @butshouldwe/oxlint-config @effect/tsgo@0.70.0 \
  oxlint@1.94.0 oxlint-tsgolint@7.0.2007 ultracite@8.0.1
pnpm exec effect-tsgo patch --oxlint
```

Keep `effect-tsgo patch --oxlint` in the consumer's prepare script.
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
timeout, and the comment, return-type, file-layout and shared-signal rules
are outside the preset's four.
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

## Verify

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
```

Tests run this README's config against the original source fixture.
They read the complete `oxlint --print-config` output, all 258 resolved rules
and severities. The four landmines rules are asserted one by one, and the
other 254 must equal the fixture's.
Oxlint 1.94 lists `jsPlugins` and the anti-slop rules in that output. Separate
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
