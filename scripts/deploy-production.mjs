import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readValidatedReleaseMigrations } from "./migration-manifest.mjs";
import { resolvePackageExecutable } from "./package-executable.mjs";
import { readValidatedReleaseRevision } from "./validate-release-state.mjs";
import {
  readActiveQueueClaimCount,
  readPendingRemoteMigrations,
} from "./validate-remote-schema.mjs";
import { HEALTH_URL } from "./verify-production-health.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PRODUCTION_DATABASE_NAME = "program-cue-db-wnam";
/* Work on the previous version outlives the maintenance deployment:
   - an active Durable Object keeps its previous code until it hibernates, for
     up to 300 seconds under Cloudflare's default deferred code updates;
   - a Queue or scheduled invocation may run for up to 15 minutes.
   The fixed wait covers the first with margin. awaitQueueQuiescence then
   requires evidence that no Queue consumer is still working. Neither proves
   that every previous-version invocation has ended, so each migration must
   stay compatible with the previous release's code (see AGENTS.md). */
export const MAINTENANCE_DRAIN_MS = 330_000;
export const QUEUE_QUIESCENCE_POLL_MS = 10_000;
export const QUEUE_QUIESCENCE_REQUIRED_POLLS = 3;
export const QUEUE_QUIESCENCE_TIMEOUT_MS = 15 * 60_000;
const MAINTENANCE_ATTEMPTS = 24;
const MAINTENANCE_RETRY_MS = 5_000;

export function wranglerDeployArgs(revision, maintenance) {
  return [
    "deploy",
    "--config",
    resolve(repositoryRoot, "build/server/wrangler.json"),
    "--var",
    `SOURCE_REVISION:${revision}`,
    "--var",
    `MAINTENANCE_MODE:${maintenance ? "true" : "false"}`,
  ];
}

export const migrateArgs = [
  "d1",
  "migrations",
  "apply",
  PRODUCTION_DATABASE_NAME,
  "--remote",
  "--config",
  resolve(repositoryRoot, "wrangler.jsonc"),
];

export function isMaintenanceHealth(status, payload) {
  return status === 503 && payload?.error?.code === "MAINTENANCE";
}

export function parseTimeTravelBookmark(stdout) {
  let bookmark;
  try {
    bookmark = JSON.parse(stdout)?.bookmark;
  } catch {
    bookmark = undefined;
  }
  if (typeof bookmark !== "string" || bookmark.trim() === "") {
    throw new Error("D1 Time Travel did not return a current bookmark.");
  }
  return bookmark.trim();
}

/**
 * Waits until consecutive checks find no unexpired Queue claim lease. A
 * consumer renews its lease while it works, so repeated empty checks show that
 * no consumer claimed or renewed work during the preceding minute. Gives up
 * after the longest time a Queue invocation may run.
 */
export async function awaitQueueQuiescence({
  readActiveClaims,
  sleep,
  log,
  pollMs = QUEUE_QUIESCENCE_POLL_MS,
  requiredPolls = QUEUE_QUIESCENCE_REQUIRED_POLLS,
  timeoutMs = QUEUE_QUIESCENCE_TIMEOUT_MS,
}) {
  let quietPolls = 0;
  for (let waitedMs = 0; ; waitedMs += pollMs) {
    const activeClaims = await readActiveClaims();
    if (activeClaims === 0) {
      quietPolls += 1;
      if (quietPolls >= requiredPolls) return;
    } else {
      quietPolls = 0;
      log(
        `${activeClaims} Queue operation(s) still hold an active claim lease; waiting.`,
      );
    }
    if (waitedMs >= timeoutMs) {
      throw new Error(
        `Queue work still held a claim lease ${Math.round(timeoutMs / 60_000)} minutes into maintenance.`,
      );
    }
    await sleep(pollMs);
  }
}

const PREVIOUS_VERSION_ROLLBACK =
  "`npx wrangler rollback <version-id>` to the version that served before maintenance began (see `npx wrangler deployments list`)";

function restoreInstructions(bookmark) {
  return `To abandon this release instead, restore the pre-migration bookmark with \`npx wrangler d1 time-travel restore ${PRODUCTION_DATABASE_NAME} --bookmark=${bookmark} -c wrangler.jsonc\`, then run ${PREVIOUS_VERSION_ROLLBACK}. Never roll the Worker back while the migrated schema is in place.`;
}

/**
 * Releases the tested build. When migrations are pending, the new build first
 * goes live in maintenance mode, so no new HTTP, Queue or cron work starts
 * while the schema changes; the drain then waits out work the previous version
 * already started. The build leaves maintenance only after the exact remote
 * schema validates. Every failure after maintenance begins keeps
 * production in maintenance and reports the operator's next action.
 */
export async function releaseProduction({
  pendingMigrations,
  deployWorker,
  awaitMaintenance,
  drain,
  readBookmark,
  applyMigrations,
  validateSchema,
  log,
}) {
  if (pendingMigrations.length === 0) {
    log("No migrations are pending; deploying without maintenance.");
    try {
      await validateSchema();
    } catch (error) {
      throw stageError(
        error,
        "Remote schema validation failed before deployment. Production is unchanged.",
      );
    }
    try {
      await deployWorker({ maintenance: false });
    } catch (error) {
      throw stageError(
        error,
        "Deployment failed. The schema needed no migration, so the previously active Worker version remains valid; inspect `npx wrangler deployments status` and rerun the release.",
      );
    }
    return { maintenance: false, bookmark: null };
  }

  log(
    `Applying ${pendingMigrations.length} migration(s) under production maintenance: ${pendingMigrations.join(", ")}.`,
  );
  try {
    await deployWorker({ maintenance: true });
  } catch (error) {
    throw stageError(
      error,
      `The maintenance deployment failed and no migration was applied. If Wrangler did not activate the new version, the previous release still serves the unchanged schema; otherwise production is in maintenance and ${PREVIOUS_VERSION_ROLLBACK} safely restores the previous release. Rerun the release after resolving the failure.`,
    );
  }
  let bookmark;
  try {
    await awaitMaintenance();
    await drain();
    bookmark = await readBookmark();
  } catch (error) {
    throw stageError(
      error,
      `Production is in maintenance and no migration was applied. Rerun the release, or run ${PREVIOUS_VERSION_ROLLBACK} to restore the previous release on the unchanged schema.`,
    );
  }
  log(`Pre-migration D1 Time Travel bookmark: ${bookmark}`);

  try {
    await applyMigrations();
    await validateSchema();
  } catch (error) {
    throw stageError(
      error,
      `Migration or schema validation failed. Production remains in maintenance; earlier migrations in this release may already be applied. To fix forward, correct only migrations absent from the remote ledger (remove their entries from scripts/migration-manifest.json, edit and refreeze them), commit and rerun the release. ${restoreInstructions(bookmark)}`,
    );
  }

  try {
    await deployWorker({ maintenance: false });
  } catch (error) {
    throw stageError(
      error,
      `Migrations are applied and validated, but leaving maintenance failed. Production remains in maintenance with this release. Rerun the release from this commit; with no pending migrations it deploys directly. ${restoreInstructions(bookmark)}`,
    );
  }
  return { maintenance: true, bookmark };
}

function stageError(error, guidance) {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`${detail}\n${guidance}`, { cause: error });
}

function wrangler(label, args, options = {}) {
  const result = spawnSync(
    resolvePackageExecutable("wrangler", "wrangler"),
    args,
    { cwd: repositoryRoot, ...options },
  );
  if (result.error) {
    throw new Error(`${label} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} failed.`);
  }
  return result;
}

async function awaitProductionMaintenance() {
  for (let attempt = 1; attempt <= MAINTENANCE_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(HEALTH_URL, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      const payload = await response.json().catch(() => null);
      if (isMaintenanceHealth(response.status, payload)) return;
    } catch {
      // Retry until the bounded attempt budget is exhausted.
    }
    await new Promise((resolveRetry) =>
      setTimeout(resolveRetry, MAINTENANCE_RETRY_MS),
    );
  }
  throw new Error("Production health never reported maintenance mode.");
}

async function run() {
  const revision = readValidatedReleaseRevision();
  const releaseMigrations = readValidatedReleaseMigrations();
  const result = await releaseProduction({
    pendingMigrations: readPendingRemoteMigrations(releaseMigrations),
    deployWorker: ({ maintenance }) =>
      wrangler(
        maintenance ? "Maintenance deployment" : "Production deployment",
        wranglerDeployArgs(revision, maintenance),
        { stdio: "inherit" },
      ),
    awaitMaintenance: awaitProductionMaintenance,
    drain: async () => {
      const sleep = (ms) =>
        new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
      console.log(
        `Draining previous-version work for ${MAINTENANCE_DRAIN_MS / 1_000} seconds.`,
      );
      await sleep(MAINTENANCE_DRAIN_MS);
      await awaitQueueQuiescence({
        readActiveClaims: readActiveQueueClaimCount,
        sleep,
        log: (message) => console.log(message),
      });
    },
    readBookmark: () =>
      parseTimeTravelBookmark(
        wrangler(
          "D1 Time Travel bookmark lookup",
          [
            "d1",
            "time-travel",
            "info",
            PRODUCTION_DATABASE_NAME,
            "--json",
            "--config",
            resolve(repositoryRoot, "wrangler.jsonc"),
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
        ).stdout,
      ),
    applyMigrations: () =>
      wrangler("Remote D1 migration", migrateArgs, { stdio: "inherit" }),
    validateSchema: () => {
      const result = spawnSync(
        process.execPath,
        [resolve(repositoryRoot, "scripts/validate-remote-schema.mjs")],
        { cwd: repositoryRoot, stdio: "inherit" },
      );
      if (result.status !== 0) {
        throw new Error("Remote D1 schema validation failed.");
      }
    },
    log: (message) => console.log(message),
  });
  console.log(
    `Production deployment used source revision ${revision}${result.maintenance ? " after migrating under maintenance" : ""}.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
