import assert from "node:assert/strict";
import test from "node:test";

import {
  awaitQueueQuiescence,
  isMaintenanceHealth,
  MAINTENANCE_DRAIN_MS,
  migrateArgs,
  parseTimeTravelBookmark,
  releaseProduction,
  wranglerDeployArgs,
} from "./deploy-production.mjs";
import { validateRemoteMigrationLedger } from "./validate-remote-schema.mjs";

function recorder(failures = {}) {
  const calls = [];
  const step = (name) => async (argument) => {
    const label =
      name === "deploy"
        ? `deploy:${argument.maintenance ? "maintenance" : "live"}`
        : name;
    calls.push(label);
    if (failures[label]) throw new Error(`${label} failed`);
    return name === "bookmark" ? "bookmark-123" : undefined;
  };
  return {
    calls,
    steps: {
      deployWorker: step("deploy"),
      awaitMaintenance: step("await-maintenance"),
      drain: step("drain"),
      readBookmark: step("bookmark"),
      applyMigrations: step("migrate"),
      validateSchema: step("schema"),
      log: () => {},
    },
  };
}

test("a release without pending migrations deploys directly after schema validation", async () => {
  const { calls, steps } = recorder();
  assert.deepEqual(
    await releaseProduction({ pendingMigrations: [], ...steps }),
    { maintenance: false, bookmark: null },
  );
  assert.deepEqual(calls, ["schema", "deploy:live"]);
});

test("pending migrations run only after maintenance is observed and drained", async () => {
  const { calls, steps } = recorder();
  assert.deepEqual(
    await releaseProduction({
      pendingMigrations: ["0060_sponsor_assets.sql"],
      ...steps,
    }),
    { maintenance: true, bookmark: "bookmark-123" },
  );
  assert.deepEqual(calls, [
    "deploy:maintenance",
    "await-maintenance",
    "drain",
    "bookmark",
    "migrate",
    "schema",
    "deploy:live",
  ]);
});

function quiescence(readings, options = {}) {
  const waits = [];
  const logs = [];
  let index = 0;
  return {
    waits,
    logs,
    run: () =>
      awaitQueueQuiescence({
        readActiveClaims: async () =>
          readings[Math.min(index++, readings.length - 1)],
        sleep: async (ms) => {
          waits.push(ms);
        },
        log: (message) => logs.push(message),
        pollMs: 10,
        requiredPolls: 3,
        timeoutMs: 100,
        ...options,
      }),
  };
}

test("the drain outlasts deferred Durable Object code updates", () => {
  assert.ok(MAINTENANCE_DRAIN_MS > 300_000);
});

test("the drain ends only after consecutive checks find no active Queue claim", async () => {
  // A single empty check between two claims must not end the drain.
  const { waits, logs, run } = quiescence([2, 0, 1, 0, 0, 0]);
  await run();
  assert.equal(waits.length, 5);
  assert.equal(logs.length, 2);
});

test("the drain fails when Queue work never stops, so no migration runs", async () => {
  const { run } = quiescence([1]);
  await assert.rejects(run(), /still held a claim lease/u);

  const { calls, steps } = recorder();
  await assert.rejects(
    releaseProduction({
      pendingMigrations: ["0060_a.sql"],
      ...steps,
      drain: run,
    }),
    /in maintenance and no migration was applied/u,
  );
  assert.equal(calls.includes("migrate"), false);
});

test("a failed maintenance deployment never migrates", async () => {
  const { calls, steps } = recorder({ "deploy:maintenance": true });
  await assert.rejects(
    releaseProduction({ pendingMigrations: ["0060_a.sql"], ...steps }),
    /no migration was applied[\s\S]*wrangler rollback <version-id>/u,
  );
  assert.deepEqual(calls, ["deploy:maintenance"]);
});

test("unobserved maintenance or a missing bookmark stops before migration", async () => {
  for (const failing of ["await-maintenance", "bookmark"]) {
    const { calls, steps } = recorder({ [failing]: true });
    await assert.rejects(
      releaseProduction({ pendingMigrations: ["0060_a.sql"], ...steps }),
      /in maintenance and no migration was applied/u,
    );
    assert.equal(calls.includes("migrate"), false);
    assert.equal(calls.includes("deploy:live"), false);
  }
});

test("migration or schema failure keeps production in maintenance with restore guidance", async () => {
  for (const failing of ["migrate", "schema"]) {
    const { calls, steps } = recorder({ [failing]: true });
    await assert.rejects(
      releaseProduction({ pendingMigrations: ["0060_a.sql"], ...steps }),
      /remains in maintenance[\s\S]*time-travel restore program-cue-db-wnam --bookmark=bookmark-123[\s\S]*Never roll the Worker back while the migrated schema is in place/u,
    );
    assert.equal(calls.includes("deploy:live"), false);
  }
});

test("a failed exit from maintenance reports that a rerun deploys directly", async () => {
  const { steps } = recorder({ "deploy:live": true });
  await assert.rejects(
    releaseProduction({ pendingMigrations: ["0060_a.sql"], ...steps }),
    /applied and validated[\s\S]*remains in maintenance[\s\S]*with no pending migrations it deploys directly/u,
  );
});

test("Wrangler commands carry the release revision and explicit maintenance state", () => {
  const revision = "3907860a49f16b7245219083efd0acb71da4ae88";
  for (const maintenance of [true, false]) {
    const args = wranglerDeployArgs(revision, maintenance);
    assert.equal(args[0], "deploy");
    assert.match(args[2], /build\/server\/wrangler\.json$/u);
    assert.deepEqual(args.slice(3), [
      "--var",
      `SOURCE_REVISION:${revision}`,
      "--var",
      `MAINTENANCE_MODE:${maintenance}`,
    ]);
  }
  assert.deepEqual(migrateArgs.slice(0, 5), [
    "d1",
    "migrations",
    "apply",
    "program-cue-db-wnam",
    "--remote",
  ]);
});

test("maintenance is recognised only from the maintenance health contract", () => {
  assert.equal(
    isMaintenanceHealth(503, { error: { code: "MAINTENANCE" } }),
    true,
  );
  assert.equal(isMaintenanceHealth(200, { ok: true }), false);
  assert.equal(
    isMaintenanceHealth(503, { error: { code: "INVALID_RUNTIME" } }),
    false,
  );
  assert.equal(isMaintenanceHealth(503, null), false);
});

test("the Time Travel bookmark must be present", () => {
  assert.equal(
    parseTimeTravelBookmark('{"bookmark":"00000085-0000024c-00004c6d"}'),
    "00000085-0000024c-00004c6d",
  );
  for (const output of ["", "{}", '{"bookmark":""}', "not json"]) {
    assert.throws(
      () => parseTimeTravelBookmark(output),
      /did not return a current bookmark/u,
    );
  }
});

test("ledger validation returns the pending migrations and rejects unfrozen applied ones", () => {
  const local = ["0001_a.sql", "0002_b.sql", "0003_c.sql"];
  assert.deepEqual(
    validateRemoteMigrationLedger(["0001_a.sql"], local, local, {
      allowPendingMigrations: true,
    }),
    ["0002_b.sql", "0003_c.sql"],
  );
  assert.throws(
    () =>
      validateRemoteMigrationLedger(local, local, local.slice(0, 2), {
        allowPendingMigrations: true,
      }),
    /not frozen in scripts\/migration-manifest\.json \(0003_c\.sql\)/u,
  );
  assert.throws(
    () =>
      validateRemoteMigrationLedger(["0002_b.sql"], local, local, {
        allowPendingMigrations: true,
      }),
    /ledger does not match this release/u,
  );
});
