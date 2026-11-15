import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  compareWithAllowList,
  cyclicEdges,
  moduleGraph,
  runtimeSpecifiers,
} from "./check-module-boundaries.mjs";

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "module-boundaries-"));
  for (const [path, source] of Object.entries(files)) {
    const file = join(root, "app/modules", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return root;
}

const twoModuleCycle = {
  "a/one.ts":
    'import { two } from "~/modules/b/two";\nexport const one = two;\n',
  "a/three.ts": "export const three = 3;\n",
  "b/two.ts":
    'import { three } from "../a/three";\nexport const two = three;\n',
  "b/types.ts": 'import type { Four } from "~/modules/c/four";\n',
  "b/reexport.ts": 'export type { Four } from "~/modules/c/four";\n',
  "c/four.ts":
    'import { one } from "~/modules/a/one";\nexport type Four = 4;\n',
  "a/one.test.ts": 'import "~/modules/c/four";\n',
  "a/fixture.test-support.ts": 'import { one } from "~/modules/c/four";\n',
};

function cycleEdgesFor(files) {
  const root = fixture(files);
  try {
    return [...cyclicEdges(moduleGraph(root)).keys()].sort();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("only runtime production imports between modules form cycles", () => {
  assert.deepEqual(cycleEdgesFor(twoModuleCycle), ["a -> b", "b -> a"]);
});

test("inline type specifiers and dynamic imports are runtime edges", () => {
  assert.deepEqual(
    cycleEdgesFor({
      ...twoModuleCycle,
      "b/inline.ts": 'import { type Four } from "~/modules/c/four";\n',
      "c/lazy.tsx":
        'export const View = () => <p />;\nawait import("~/modules/b/two");\n',
    }),
    ["a -> b", "b -> a", "b -> c", "c -> a", "c -> b"],
  );
});

test("runtimeSpecifiers ignores erased type imports and exports", () => {
  assert.deepEqual(
    runtimeSpecifiers(
      [
        'import type { A } from "a";',
        'import { type B } from "b";',
        'export type { C } from "c";',
        'export * from "d";',
        "const e = `import f from 'f'`;",
      ].join("\n"),
    ),
    ["b", "d"],
  );
});

test("the allow-list ratchet rejects new edges and stale entries", () => {
  const edges = new Map([
    ["a -> b", "app/modules/a/one.ts imports ~/modules/b/two"],
    ["b -> a", "app/modules/b/two.ts imports ../a/three"],
  ]);

  assert.deepEqual(compareWithAllowList(edges, ["a -> b", "b -> a"]), {
    added: [],
    stale: [],
  });
  assert.deepEqual(compareWithAllowList(edges, ["a -> b", "c -> d"]), {
    added: ["b -> a (app/modules/b/two.ts imports ../a/three)"],
    stale: ["c -> d"],
  });
});
