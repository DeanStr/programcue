import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDirectory = resolve(repositoryRoot, "migrations");
export const MIGRATION_MANIFEST_PATH = resolve(
  repositoryRoot,
  "scripts/migration-manifest.json",
);
const MIGRATION_FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const FREEZE_COMMAND = "npm run db:migrations:freeze";

/*
 * Frozen migrations are those included in a production release. Their
 * SHA-256 digests are checked in so an edit, rename or deletion fails
 * validation; later migrations stay editable until a release freezes them.
 */

export function hashMigration(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

export function readLocalMigrations(directory = migrationsDirectory) {
  return readdirSync(directory)
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort()
    .map((name) => ({
      name,
      sha256: hashMigration(readFileSync(resolve(directory, name))),
    }));
}

export function readMigrationManifest(path = MIGRATION_MANIFEST_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Returns integrity issues; frozen entries must be an unchanged prefix. */
export function validateMigrationManifest(manifest, localMigrations) {
  const frozen = manifest?.frozenMigrations;
  if (!Array.isArray(frozen) || frozen.length === 0) {
    return ["The migration manifest must list at least one frozen migration."];
  }
  const issues = [];
  for (const [index, entry] of frozen.entries()) {
    if (
      typeof entry?.name !== "string" ||
      !MIGRATION_FILE_PATTERN.test(entry.name) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256)
    ) {
      issues.push(`Frozen migration entry ${index + 1} is malformed.`);
      continue;
    }
    const local = localMigrations[index];
    if (local?.name !== entry.name) {
      issues.push(
        `Frozen migration ${entry.name} is missing, renamed or out of order (found ${local?.name ?? "no file"} at position ${index + 1}).`,
      );
      continue;
    }
    if (local.sha256 !== entry.sha256) {
      issues.push(
        `Frozen migration ${entry.name} changed after it was released. Restore its released content and add a new numbered migration instead.`,
      );
    }
  }
  return issues;
}

/** A release may apply only migrations that are frozen in its own commit. */
export function validateReleaseMigrationManifest(manifest, localMigrations) {
  const issues = validateMigrationManifest(manifest, localMigrations);
  if (issues.length > 0) return issues;
  const unfrozen = localMigrations
    .slice(manifest.frozenMigrations.length)
    .map(({ name }) => name);
  if (unfrozen.length > 0) {
    issues.push(
      `Migrations are not frozen for this release (${unfrozen.join(", ")}). Run ${FREEZE_COMMAND} and commit scripts/migration-manifest.json.`,
    );
  }
  return issues;
}

/** Appends every unfrozen local migration; never rewrites a frozen digest. */
export function freezeMigrationManifest(manifest, localMigrations) {
  const issues = validateMigrationManifest(manifest, localMigrations);
  if (issues.length > 0) {
    throw new Error(
      `The migration manifest cannot be extended:\n- ${issues.join("\n- ")}`,
    );
  }
  return {
    ...manifest,
    frozenMigrations: [
      ...manifest.frozenMigrations,
      ...localMigrations.slice(manifest.frozenMigrations.length),
    ],
  };
}

export function readValidatedReleaseMigrations() {
  const localMigrations = readLocalMigrations();
  const issues = validateReleaseMigrationManifest(
    readMigrationManifest(),
    localMigrations,
  );
  if (issues.length > 0) {
    throw new Error(
      `Release migrations are not frozen and intact:\n- ${issues.join("\n- ")}`,
    );
  }
  return localMigrations.map(({ name }) => name);
}

function run() {
  const mode = process.argv[2] ?? "--verify";
  const localMigrations = readLocalMigrations();
  const manifest = readMigrationManifest();
  if (mode === "--freeze") {
    const frozen = freezeMigrationManifest(manifest, localMigrations);
    writeFileSync(
      MIGRATION_MANIFEST_PATH,
      `${JSON.stringify(frozen, null, 2)}\n`,
    );
    const added =
      frozen.frozenMigrations.length - manifest.frozenMigrations.length;
    console.log(
      `Froze ${added} migration${added === 1 ? "" : "s"}; ${frozen.frozenMigrations.length} migrations are now immutable.`,
    );
    return;
  }
  if (mode !== "--verify" && mode !== "--release") {
    throw new Error(`Unsupported migration manifest mode: ${mode}`);
  }
  const issues =
    mode === "--release"
      ? validateReleaseMigrationManifest(manifest, localMigrations)
      : validateMigrationManifest(manifest, localMigrations);
  if (issues.length > 0) {
    throw new Error(
      `Migration manifest validation failed:\n- ${issues.join("\n- ")}`,
    );
  }
  console.log(
    `Migration manifest is intact (${manifest.frozenMigrations.length} frozen, ${localMigrations.length - manifest.frozenMigrations.length} unfrozen).`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
