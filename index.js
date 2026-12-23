import { fileURLToPath } from "node:url";

import { antipattern, correctness, effectNative } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";

// An absolute path computed from this module, so oxlint loads the plugin
// however the consuming project lays out node_modules. Landmines 0.2.0 ships
// one `landmines` plugin; the four category entrypoints are gone.
const landmines = fileURLToPath(import.meta.resolve("@interfere/landmines"));

// The test-isolation guards run on test files only, so a consumer's source
// keeps its module-scope signals and controllers. The names are the ones
// landmines calls test files, across every extension oxlint lints.
const testNames = ["test", "spec", "e2e", "fixture", "test-utils"];
const testFiles = testNames.map((name) => `**/*.${name}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`);

// Categories, root-only options and ignores stay in the consumer config.
export default defineConfig({
  extends: [correctness, antipattern, effectNative, antiSlop],
  jsPlugins: [{ name: "landmines", specifier: landmines }],
  rules: {
    "anti-slop/require-readable-spacing": "off",
    // Fleet test policy (bsw-vitest 1.1.0): no vi.mock or vi.doMock; fake the
    // boundary through its real interface. Pinned so an Ultracite bump cannot
    // drop the ban without failing tests/module-mocking.test.mjs.
    "anti-slop/no-module-mocking": "error",
    // Fleet test policy: no real sleep where a fake clock or an event works.
    // Only these four landmines rules are on everywhere. The rest of
    // landmines stays off: it bans fakes the policy allows, comments and
    // explicit return types. tests/landmines.test.mjs fails when a pin drops
    // or another rule turns on.
    "landmines/no-fixed-sleep": "error",
    "landmines/no-unsignaled-poll": "error",
    "landmines/strict-msw": "error",
    "landmines/package-exports": "error",
  },
  overrides: [
    {
      // Fleet test policy: a test outcome must not depend on how busy the host
      // was. Scoped to test files: a module-scope AbortSignal.timeout or
      // AbortController is ordinary source, and --print-config cannot see this,
      // so tests/landmines.test.mjs proves the scope by linting.
      files: testFiles,
      rules: {
        "landmines/no-elapsed-time-bound": "error",
        "landmines/no-imported-mutation": "error",
        "landmines/no-shared-signal": "error",
      },
    },
  ],
});
