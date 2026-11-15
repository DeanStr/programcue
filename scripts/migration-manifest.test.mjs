import assert from "node:assert/strict";
import test from "node:test";

import {
  freezeMigrationManifest,
  hashMigration,
  readLocalMigrations,
  readMigrationManifest,
  validateMigrationManifest,
  validateReleaseMigrationManifest,
} from "./migration-manifest.mjs";

const local = [
  { name: "0001_baseline.sql", sha256: hashMigration("CREATE TABLE a (id);") },
  { name: "0002_add_b.sql", sha256: hashMigration("CREATE TABLE b (id);") },
  { name: "0003_add_c.sql", sha256: hashMigration("CREATE TABLE c (id);") },
];

test("the checked-in manifest matches every frozen migration file", () => {
  const manifest = readMigrationManifest();
  assert.deepEqual(
    validateMigrationManifest(manifest, readLocalMigrations()),
    [],
  );
  // Deployed through 0059 at 2663a312 (19 October release evidence).
  assert.ok(
    manifest.frozenMigrations.some(
      ({ name }) => name === "0059_sponsor_retention_guards.sql",
    ),
  );
});

test("frozen migrations cannot be edited, renamed, deleted or reordered", () => {
  const manifest = { frozenMigrations: local.slice(0, 2) };
  assert.deepEqual(validateMigrationManifest(manifest, local), []);

  const edited = [
    { ...local[0], sha256: hashMigration("-- edited") },
    ...local.slice(1),
  ];
  assert.match(
    validateMigrationManifest(manifest, edited).join("\n"),
    /0001_baseline\.sql changed after it was released/u,
  );

  const renamed = [
    { ...local[0], name: "0001_renamed.sql" },
    ...local.slice(1),
  ];
  assert.match(
    validateMigrationManifest(manifest, renamed).join("\n"),
    /0001_baseline\.sql is missing, renamed or out of order/u,
  );

  assert.match(
    validateMigrationManifest(manifest, local.slice(1)).join("\n"),
    /0001_baseline\.sql is missing/u,
  );
  assert.match(
    validateMigrationManifest({ frozenMigrations: [] }, local).join("\n"),
    /at least one frozen migration/u,
  );
  assert.match(
    validateMigrationManifest(
      { frozenMigrations: [{ name: local[0].name, sha256: "short" }] },
      local,
    ).join("\n"),
    /entry 1 is malformed/u,
  );
});

test("unfrozen migrations stay editable but block a release", () => {
  const manifest = { frozenMigrations: local.slice(0, 2) };
  const editedPending = [
    ...local.slice(0, 2),
    { ...local[2], sha256: hashMigration("-- revised before release") },
  ];
  assert.deepEqual(validateMigrationManifest(manifest, editedPending), []);
  assert.match(
    validateReleaseMigrationManifest(manifest, editedPending).join("\n"),
    /not frozen for this release \(0003_add_c\.sql\).*db:migrations:freeze/u,
  );
  assert.deepEqual(
    validateReleaseMigrationManifest({ frozenMigrations: local }, local),
    [],
  );
});

test("freezing appends pending digests and never rewrites a frozen one", () => {
  const manifest = { frozenMigrations: local.slice(0, 1) };
  assert.deepEqual(freezeMigrationManifest(manifest, local), {
    frozenMigrations: local,
  });
  const edited = [
    { ...local[0], sha256: hashMigration("-- edited") },
    ...local.slice(1),
  ];
  assert.throws(
    () => freezeMigrationManifest(manifest, edited),
    /cannot be extended[\s\S]*0001_baseline\.sql changed/u,
  );
});
