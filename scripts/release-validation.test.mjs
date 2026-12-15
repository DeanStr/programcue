import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { runSequence } from "./process-runner.mjs";
import { releaseSteps } from "./run-release.mjs";
import { validateReleaseStateEvidence } from "./validate-release-state.mjs";
import {
  pendingTaskConfigurationInventoryQuery,
  publicSiteMigrationName,
  publicSiteProgrammeMembershipGuardMigrationName,
  publicSiteRelationshipGuardMigrationName,
  publicSpeakerConfirmationGuardMigrationName,
  requiredBrandAssetColumns,
  requiredBrandSchemaObjects,
  requiredFeaturedSpeakerRelationshipObjects,
  requiredPublicSiteColumns,
  requiredPublicSiteForeignKeys,
  requiredPublicSiteSchemaObjects,
  requiredReviewerAiReviewColumns,
  requiredReviewerAiSchemaObjects,
  requiredReviewerAiSuggestionColumns,
  requiredSessionParticipationDecisionColumns,
  requiredSpeakerRelationshipIdentityObjects,
  reviewerAiMigrationName,
  sessionParticipationDecisionsMigrationName,
  speakerRelationshipIdentityGuardMigrationName,
  taskInstanceConfigurationSnapshotMigrationName,
  validatePendingTaskConfigurationInventory,
  validateRemoteSchemaEvidence,
} from "./validate-remote-schema.mjs";
import { validateProductionHealth } from "./verify-production-health.mjs";

const migrations = [
  "0032_decision_draft_preview_contract.sql",
  "0032_event_brand_asset_normalization.sql",
  "0033_decision_draft_session_format.sql",
  "0034_reviewer_ai_suggestions.sql",
  reviewerAiMigrationName,
  publicSiteMigrationName,
];
const relationshipGuardMigrations = [
  ...migrations,
  publicSiteRelationshipGuardMigrationName,
];
const programmeMembershipGuardMigrations = [
  ...relationshipGuardMigrations,
  publicSiteProgrammeMembershipGuardMigrationName,
];
const publicSpeakerConfirmationGuardMigrations = [
  ...programmeMembershipGuardMigrations,
  publicSpeakerConfirmationGuardMigrationName,
];
const speakerRelationshipIdentityGuardMigrations = [
  ...publicSpeakerConfirmationGuardMigrations,
  speakerRelationshipIdentityGuardMigrationName,
];
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/* Release preflight freezes every local migration before remote validation. */
function validateEvidence(response, localMigrationNames, options = {}) {
  return validateRemoteSchemaEvidence(response, localMigrationNames, {
    frozenMigrationNames: localMigrationNames,
    ...options,
  });
}

function columnEvidence(requiredColumns, tableName) {
  return [...requiredColumns].map(
    ([name, { type, notnull, defaultValue, pk }], cid) => ({
      cid,
      name,
      type,
      notnull,
      dflt_value: defaultValue,
      pk: pk ?? 0,
      ...(tableName ? { tableName } : {}),
    }),
  );
}

function foreignKeyEvidence() {
  const nextId = new Map();
  return requiredPublicSiteForeignKeys.flatMap(
    ({ tableName, targetTable, columns, onDelete }) => {
      const id = nextId.get(tableName) ?? 0;
      nextId.set(tableName, id + 1);
      return columns.map(([from, to], seq) => ({
        tableName,
        id,
        seq,
        table: targetTable,
        from,
        to,
        on_delete: onDelete,
      }));
    },
  );
}

function remoteEvidence(appliedMigrations = migrations) {
  return [
    {
      success: true,
      results: appliedMigrations.map((name) => ({ name })),
    },
    {
      success: true,
      results: columnEvidence(requiredBrandAssetColumns),
    },
    {
      success: true,
      results: [
        ...[...requiredBrandSchemaObjects].map(([name, type]) => ({
          name,
          type,
          sql: null,
        })),
        ...[...requiredReviewerAiSchemaObjects].map(([name, type]) => ({
          name,
          type,
          sql:
            name === "idx_reviewer_ai_operations_assignment_usage"
              ? "CREATE INDEX idx_reviewer_ai_operations_assignment_usage ON operation_jobs(event_id, json_extract(payload_json, '$.assignmentId'), created_at DESC)"
              : `CREATE ${type} ${name}`,
        })),
        ...[...requiredPublicSiteSchemaObjects].map(([name, type]) => ({
          name,
          type,
          sql:
            name === "idx_event_site_sponsors_order"
              ? "CREATE INDEX idx_event_site_sponsors_order ON event_site_sponsors(event_id, tier, position, name, id)"
              : name === "idx_event_session_recordings_public"
                ? "CREATE INDEX idx_event_session_recordings_public ON event_session_recordings(event_id, published_at, session_id) WHERE published_at IS NOT NULL"
                : name ===
                    "prevent_referenced_public_session_eligibility_change"
                  ? appliedMigrations.includes(
                      publicSpeakerConfirmationGuardMigrationName,
                    )
                    ? "CREATE TRIGGER prevent_referenced_public_session_eligibility_change BEFORE UPDATE OF status, visibility ON sessions WHEN NEW.status <> 'published' OR NEW.visibility <> 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'session' OR reference.kind = 'speaker' AND relation.visibility = 'public' AND profile_status = 'published' AND participation_status = 'confirmed' AND session_id <> OLD.id) OR EXISTS (SELECT 1 FROM event_session_recordings recording WHERE recording.published_at IS NOT NULL) BEGIN SELECT 1; END"
                    : appliedMigrations.includes(
                          publicSiteProgrammeMembershipGuardMigrationName,
                        )
                      ? "CREATE TRIGGER prevent_referenced_public_session_eligibility_change BEFORE UPDATE OF status, visibility ON sessions WHEN NEW.status <> 'published' OR NEW.visibility <> 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'session' OR reference.kind = 'speaker' AND relation.visibility = 'public' AND profile_status = 'published' AND session_id <> OLD.id) OR EXISTS (SELECT 1 FROM event_session_recordings recording WHERE recording.published_at IS NOT NULL) BEGIN SELECT 1; END"
                      : "CREATE TRIGGER prevent_referenced_public_session_eligibility_change BEFORE UPDATE OF status, visibility ON sessions WHEN NEW.status <> 'published' OR NEW.visibility <> 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'session' OR reference.kind = 'speaker' AND participation_status = 'confirmed' AND content_status = 'approved') OR EXISTS (SELECT 1 FROM event_session_recordings recording WHERE recording.published_at IS NOT NULL) BEGIN SELECT 1; END"
                  : "CREATE TRIGGER prevent_referenced_public_speaker_profile_demotion BEFORE UPDATE OF profile_status ON people WHEN OLD.profile_status = 'published' AND NEW.profile_status <> 'published' AND reference.kind = 'speaker' AND EXISTS (SELECT 1 FROM event_public_site_references) BEGIN SELECT 1; END",
        })),
        ...[...requiredFeaturedSpeakerRelationshipObjects].map(
          ([name, type]) => ({
            name,
            type,
            sql:
              name ===
              "prevent_referenced_public_speaker_relationship_visibility_change"
                ? appliedMigrations.includes(
                    publicSpeakerConfirmationGuardMigrationName,
                  )
                  ? "CREATE TRIGGER prevent_referenced_public_speaker_relationship_visibility_change BEFORE UPDATE OF visibility, participation_status ON session_speakers WHEN OLD.visibility = 'public' AND OLD.participation_status = 'confirmed' AND (NEW.visibility <> 'public' OR NEW.participation_status <> 'confirmed') AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker') AND alternative_relation.participation_status = 'confirmed' AND session_id <> OLD.session_id BEGIN SELECT RAISE(ABORT, 'Remove this featured speaker from published event sites before hiding, unconfirming, or removing their final public confirmed session relationship'); END"
                  : "CREATE TRIGGER prevent_referenced_public_speaker_relationship_visibility_change BEFORE UPDATE OF visibility ON session_speakers WHEN OLD.visibility = 'public' AND NEW.visibility <> 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker') AND session_id <> OLD.session_id BEGIN SELECT RAISE(ABORT, 'Remove this featured speaker from published event sites before hiding or removing their final public session relationship'); END"
                : appliedMigrations.includes(
                      publicSpeakerConfirmationGuardMigrationName,
                    )
                  ? "CREATE TRIGGER prevent_referenced_public_speaker_relationship_delete BEFORE DELETE ON session_speakers WHEN OLD.visibility = 'public' AND OLD.participation_status = 'confirmed' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker') AND alternative_relation.participation_status = 'confirmed' AND session_id <> OLD.session_id BEGIN SELECT RAISE(ABORT, 'Remove this featured speaker from published event sites before hiding, unconfirming, or removing their final public confirmed session relationship'); END"
                  : "CREATE TRIGGER prevent_referenced_public_speaker_relationship_delete BEFORE DELETE ON session_speakers WHEN OLD.visibility = 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker') AND session_id <> OLD.session_id BEGIN SELECT RAISE(ABORT, 'Remove this featured speaker from published event sites before hiding or removing their final public session relationship'); END",
          }),
        ),
        ...(appliedMigrations.includes(
          speakerRelationshipIdentityGuardMigrationName,
        )
          ? [...requiredSpeakerRelationshipIdentityObjects].map(
              ([name, type]) => ({
                name,
                type,
                sql: "CREATE TRIGGER session_speakers_identity_immutable BEFORE UPDATE OF event_id, session_id, person_id ON session_speakers WHEN NEW.event_id <> OLD.event_id OR NEW.session_id <> OLD.session_id OR (NEW.person_id <> OLD.person_id AND NOT (NEW.person_id LIKE 'retained-participant-%' AND retained.id = NEW.person_id AND profile_status = 'archived' AND retained.last_operation_id = event.last_operation_id AND event.id = OLD.event_id AND participant_retention_completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.event_id = OLD.event_id AND reference.kind = 'speaker' AND reference.record_id = OLD.person_id))) BEGIN SELECT RAISE(ABORT, 'Session speaker relationship identity is immutable'); END",
              }),
            )
          : []),
      ],
    },
    { success: true, results: columnEvidence(requiredReviewerAiReviewColumns) },
    { success: true, results: columnEvidence(requiredReviewerAiReviewColumns) },
    {
      success: true,
      results: columnEvidence(requiredReviewerAiSuggestionColumns),
    },
    { success: true, results: [{ quick_check: "ok" }] },
    { success: true, results: [] },
    {
      success: true,
      results: [...requiredPublicSiteColumns].flatMap(([tableName, columns]) =>
        columnEvidence(columns, tableName),
      ),
    },
    {
      success: true,
      results: foreignKeyEvidence(),
    },
    { success: true, results: [{ invalidCount: 0 }] },
    { success: true, results: [] },
    {
      success: true,
      results: columnEvidence(requiredSessionParticipationDecisionColumns),
    },
  ];
}

test("participant-task snapshot preflight rejects ambiguous legacy configuration", () => {
  assert.equal(
    validatePendingTaskConfigurationInventory([
      {
        recordType: "template",
        recordId: "link-valid",
        taskType: "link_visit",
        targetType: "speaker",
        configurationJson: JSON.stringify({
          destinationUrl: "https://example.test/brief",
        }),
      },
      {
        recordType: "template",
        recordId: "slides-valid",
        taskType: "file_upload",
        targetType: "session",
        configurationJson: JSON.stringify({
          fileScope: "session_deliverable",
        }),
      },
    ]),
    2,
  );
  assert.throws(
    () =>
      validatePendingTaskConfigurationInventory([
        {
          recordType: "instance",
          recordId: "link-mismatched-but-plausible",
          taskType: "link_visit",
          targetType: "speaker",
          configurationJson: JSON.stringify({
            destinationUrl: "https://example.test/brief",
          }),
        },
      ]),
    /link-mismatched-but-plausible/u,
  );
  assert.throws(
    () =>
      validatePendingTaskConfigurationInventory([
        {
          recordType: "template",
          recordId: "link-legacy",
          taskType: "link_visit",
          targetType: "speaker",
          configurationJson: "{}",
        },
        {
          recordType: "instance",
          recordId: "slides-ambiguous",
          taskType: "file_upload",
          targetType: "speaker",
          configurationJson: JSON.stringify({
            fileScope: "session_deliverable",
          }),
        },
      ]),
    /link-legacy.*slides-ambiguous.*Completing or waiving an instance does not repair its historical snapshot.*inferred file scope are not accepted/u,
  );
  assert.throws(
    () =>
      validatePendingTaskConfigurationInventory([
        {
          recordType: "template",
          recordId: "credential-link",
          taskType: "link_visit",
          targetType: "speaker",
          configurationJson: JSON.stringify({
            destinationUrl: "https://user:secret@example.test/brief",
          }),
        },
      ]),
    /credential-link/u,
  );
  assert.throws(
    () =>
      validatePendingTaskConfigurationInventory([
        {
          recordType: "instance",
          recordId: "null-destination",
          taskType: "link_visit",
          targetType: "speaker",
          configurationJson: '{"destinationUrl":null}',
        },
      ]),
    /null-destination/u,
  );
  const everyReportedId = Array.from({ length: 21 }, (_, index) => ({
    recordType: "instance",
    recordId: `reported-instance-${index + 1}`,
    taskType: "link_visit",
    targetType: "speaker",
    configurationJson: "{}",
  }));
  assert.throws(
    () => validatePendingTaskConfigurationInventory(everyReportedId),
    /reported-instance-1.*reported-instance-21/u,
  );
  assert.match(taskInstanceConfigurationSnapshotMigrationName, /^0049_/u);

  const pendingMigrations = [
    ...speakerRelationshipIdentityGuardMigrations,
    taskInstanceConfigurationSnapshotMigrationName,
  ];
  const evidence = remoteEvidence(speakerRelationshipIdentityGuardMigrations);
  evidence[11].results = [
    {
      recordType: "template",
      recordId: "legacy-link",
      taskType: "link_visit",
      targetType: "speaker",
      configurationJson: "{}",
    },
  ];
  assert.throws(
    () =>
      validateEvidence(evidence, pendingMigrations, {
        allowPendingMigrations: true,
      }),
    /legacy-link.*before migration 0049/u,
  );
});

test("participant-task snapshot preflight inventories reverse template mismatches", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE task_templates (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      task_type TEXT NOT NULL,
      target_type TEXT NOT NULL,
      configuration_json TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE task_instances (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      template_id TEXT,
      task_type TEXT NOT NULL,
      target_type TEXT NOT NULL
    );
    INSERT INTO task_templates (
      id, event_id, task_type, target_type, configuration_json, status
    ) VALUES (
      'link-template', 'event-one', 'link_visit', 'speaker',
      '{"destinationUrl":"https://example.test/brief"}', 'active'
    );
    INSERT INTO task_instances (
      id, event_id, template_id, task_type, target_type
    ) VALUES (
      'reverse-mismatch', 'event-one', 'link-template', 'checklist', 'speaker'
    );
  `);
  const rows = database.prepare(pendingTaskConfigurationInventoryQuery).all();
  assert.deepEqual(
    rows.map((row) => [row.recordType, row.recordId]),
    [
      ["template", "link-template"],
      ["instance", "reverse-mismatch"],
    ],
  );
  assert.throws(
    () => validatePendingTaskConfigurationInventory(rows),
    /reverse-mismatch/u,
  );
  database.close();
});

test("remote schema validation requires the exact migration ledger and deployed schema contracts", () => {
  assert.deepEqual(validateEvidence(remoteEvidence(), migrations), {
    migrationCount: 6,
    pendingMigrationCount: 0,
    brandingColumnCount: 7,
    brandingObjectCount: 11,
    reviewerAiColumnCount: 12,
    reviewerAiObjectCount: 14,
    publicSiteColumnCount: 28,
    publicSiteObjectCount: 4,
    publicSiteForeignKeyCount: 9,
  });

  const pendingEvidence = remoteEvidence(migrations.slice(0, 2));
  assert.deepEqual(
    validateEvidence(pendingEvidence, migrations, {
      allowPendingMigrations: true,
    }),
    {
      migrationCount: 2,
      pendingMigrationCount: 4,
      brandingColumnCount: 7,
      brandingObjectCount: 11,
      reviewerAiColumnCount: 0,
      reviewerAiObjectCount: 0,
      publicSiteColumnCount: 0,
      publicSiteObjectCount: 0,
      publicSiteForeignKeyCount: 0,
    },
  );
  const sharedReviewerAiBaseline = remoteEvidence(migrations.slice(0, 4));
  assert.deepEqual(
    validateEvidence(sharedReviewerAiBaseline, migrations, {
      allowPendingMigrations: true,
    }),
    {
      migrationCount: 4,
      pendingMigrationCount: 2,
      brandingColumnCount: 7,
      brandingObjectCount: 11,
      reviewerAiColumnCount: 0,
      reviewerAiObjectCount: 0,
      publicSiteColumnCount: 0,
      publicSiteObjectCount: 0,
      publicSiteForeignKeyCount: 0,
    },
  );
  const reorderedLedger = remoteEvidence();
  reorderedLedger[0].results.reverse();
  assert.throws(
    () =>
      validateEvidence(reorderedLedger, migrations, {
        allowPendingMigrations: true,
      }),
    /ledger does not match this release/u,
  );

  const missingMigration = remoteEvidence(migrations.slice(0, 2));
  missingMigration[0].results.shift();
  assert.throws(
    () =>
      validateEvidence(missingMigration, migrations, {
        allowPendingMigrations: true,
      }),
    /missing: 0032_decision_draft_preview_contract\.sql.*order mismatch: yes/u,
  );

  assert.throws(
    () =>
      validateRemoteSchemaEvidence(remoteEvidence(), migrations, {
        frozenMigrationNames: migrations.slice(0, 5),
      }),
    /applied migrations that this release has not frozen.*0037_public_event_site\.sql/u,
  );
  assert.throws(
    () => validateRemoteSchemaEvidence(remoteEvidence(), migrations),
    /requires the frozen migration list/u,
  );

  const missingTrigger = remoteEvidence();
  missingTrigger[2].results = missingTrigger[2].results.filter(
    ({ name }) => name !== "events_retire_unreferenced_brand_assets",
  );
  assert.throws(
    () => validateEvidence(missingTrigger, migrations),
    /missing required trigger events_retire_unreferenced_brand_assets/u,
  );

  const missingReviewerTrigger = remoteEvidence();
  missingReviewerTrigger[2].results = missingReviewerTrigger[2].results.filter(
    ({ name }) => name !== "reviewer_ai_suggestions_import_requires_review",
  );
  assert.throws(
    () => validateEvidence(missingReviewerTrigger, migrations),
    /missing required trigger reviewer_ai_suggestions_import_requires_review/u,
  );

  const missingPublicSiteTrigger = remoteEvidence();
  missingPublicSiteTrigger[2].results =
    missingPublicSiteTrigger[2].results.filter(
      ({ name }) =>
        name !== "prevent_referenced_public_session_eligibility_change",
    );
  assert.throws(
    () => validateEvidence(missingPublicSiteTrigger, migrations),
    /missing required trigger prevent_referenced_public_session_eligibility_change/u,
  );

  const stalePublicSiteTrigger = remoteEvidence();
  stalePublicSiteTrigger[2].results.find(
    ({ name }) =>
      name === "prevent_referenced_public_session_eligibility_change",
  ).sql =
    "CREATE TRIGGER prevent_referenced_public_session_eligibility_change BEFORE UPDATE ON sessions BEGIN SELECT 1; END";
  assert.throws(
    () => validateEvidence(stalePublicSiteTrigger, migrations),
    /public-session eligibility trigger has the wrong protection contract/u,
  );

  assert.deepEqual(
    validateEvidence(
      remoteEvidence(relationshipGuardMigrations),
      relationshipGuardMigrations,
    ),
    {
      migrationCount: 7,
      pendingMigrationCount: 0,
      brandingColumnCount: 7,
      brandingObjectCount: 11,
      reviewerAiColumnCount: 12,
      reviewerAiObjectCount: 14,
      publicSiteColumnCount: 28,
      publicSiteObjectCount: 6,
      publicSiteForeignKeyCount: 9,
    },
  );

  const missingRelationshipTrigger = remoteEvidence(
    relationshipGuardMigrations,
  );
  missingRelationshipTrigger[2].results =
    missingRelationshipTrigger[2].results.filter(
      ({ name }) =>
        name !== "prevent_referenced_public_speaker_relationship_delete",
    );
  assert.throws(
    () =>
      validateEvidence(missingRelationshipTrigger, relationshipGuardMigrations),
    /missing required trigger prevent_referenced_public_speaker_relationship_delete/u,
  );

  const staleRelationshipTrigger = remoteEvidence(relationshipGuardMigrations);
  staleRelationshipTrigger[2].results.find(
    ({ name }) =>
      name ===
      "prevent_referenced_public_speaker_relationship_visibility_change",
  ).sql =
    "CREATE TRIGGER prevent_referenced_public_speaker_relationship_visibility_change BEFORE UPDATE ON session_speakers BEGIN SELECT 1; END";
  assert.throws(
    () =>
      validateEvidence(staleRelationshipTrigger, relationshipGuardMigrations),
    /featured-speaker relationship visibility trigger has the wrong protection contract/u,
  );

  assert.deepEqual(
    validateEvidence(
      remoteEvidence(programmeMembershipGuardMigrations),
      programmeMembershipGuardMigrations,
    ),
    {
      migrationCount: 8,
      pendingMigrationCount: 0,
      brandingColumnCount: 7,
      brandingObjectCount: 11,
      reviewerAiColumnCount: 12,
      reviewerAiObjectCount: 14,
      publicSiteColumnCount: 28,
      publicSiteObjectCount: 6,
      publicSiteForeignKeyCount: 9,
    },
  );

  const staleAlignedSessionTrigger = remoteEvidence(
    programmeMembershipGuardMigrations,
  );
  staleAlignedSessionTrigger[2].results.find(
    ({ name }) =>
      name === "prevent_referenced_public_session_eligibility_change",
  ).sql =
    "CREATE TRIGGER prevent_referenced_public_session_eligibility_change BEFORE UPDATE OF status, visibility ON sessions WHEN NEW.status <> 'published' OR NEW.visibility <> 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'session' OR reference.kind = 'speaker' AND participation_status = 'confirmed' AND content_status = 'approved') OR EXISTS (SELECT 1 FROM event_session_recordings recording WHERE recording.published_at IS NOT NULL) BEGIN SELECT 1; END";
  assert.throws(
    () =>
      validateEvidence(
        staleAlignedSessionTrigger,
        programmeMembershipGuardMigrations,
      ),
    /public-session eligibility trigger has the wrong protection contract/u,
  );

  assert.deepEqual(
    validateEvidence(
      remoteEvidence(publicSpeakerConfirmationGuardMigrations),
      publicSpeakerConfirmationGuardMigrations,
    ),
    {
      migrationCount: 9,
      pendingMigrationCount: 0,
      brandingColumnCount: 7,
      brandingObjectCount: 11,
      reviewerAiColumnCount: 12,
      reviewerAiObjectCount: 14,
      publicSiteColumnCount: 28,
      publicSiteObjectCount: 6,
      publicSiteForeignKeyCount: 9,
    },
  );

  const staleConfirmedSpeakerTrigger = remoteEvidence(
    publicSpeakerConfirmationGuardMigrations,
  );
  staleConfirmedSpeakerTrigger[2].results.find(
    ({ name }) =>
      name ===
      "prevent_referenced_public_speaker_relationship_visibility_change",
  ).sql =
    "CREATE TRIGGER prevent_referenced_public_speaker_relationship_visibility_change BEFORE UPDATE OF visibility ON session_speakers WHEN OLD.visibility = 'public' AND NEW.visibility <> 'public' AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker') AND session_id <> OLD.session_id BEGIN SELECT RAISE(ABORT, 'Remove this featured speaker from published event sites before hiding or removing their final public session relationship'); END";
  assert.throws(
    () =>
      validateEvidence(
        staleConfirmedSpeakerTrigger,
        publicSpeakerConfirmationGuardMigrations,
      ),
    /featured-speaker relationship visibility trigger has the wrong protection contract/u,
  );

  assert.deepEqual(
    validateEvidence(
      remoteEvidence(speakerRelationshipIdentityGuardMigrations),
      speakerRelationshipIdentityGuardMigrations,
    ),
    {
      migrationCount: 10,
      pendingMigrationCount: 0,
      brandingColumnCount: 7,
      brandingObjectCount: 11,
      reviewerAiColumnCount: 12,
      reviewerAiObjectCount: 14,
      publicSiteColumnCount: 28,
      publicSiteObjectCount: 6,
      publicSiteForeignKeyCount: 9,
    },
  );

  const missingIdentityTrigger = remoteEvidence(
    speakerRelationshipIdentityGuardMigrations,
  );
  missingIdentityTrigger[2].results = missingIdentityTrigger[2].results.filter(
    ({ name }) => name !== "session_speakers_identity_immutable",
  );
  assert.throws(
    () =>
      validateEvidence(
        missingIdentityTrigger,
        speakerRelationshipIdentityGuardMigrations,
      ),
    /missing required trigger session_speakers_identity_immutable/u,
  );

  const staleIdentityTrigger = remoteEvidence(
    speakerRelationshipIdentityGuardMigrations,
  );
  staleIdentityTrigger[2].results.find(
    ({ name }) => name === "session_speakers_identity_immutable",
  ).sql =
    "CREATE TRIGGER session_speakers_identity_immutable BEFORE UPDATE OF visibility ON session_speakers BEGIN SELECT 1; END";
  assert.throws(
    () =>
      validateEvidence(
        staleIdentityTrigger,
        speakerRelationshipIdentityGuardMigrations,
      ),
    /session-speaker identity trigger has the wrong protection contract/u,
  );

  const invertedFeaturedIdentityTrigger = remoteEvidence(
    speakerRelationshipIdentityGuardMigrations,
  );
  invertedFeaturedIdentityTrigger[2].results.find(
    ({ name }) => name === "session_speakers_identity_immutable",
  ).sql =
    "CREATE TRIGGER session_speakers_identity_immutable BEFORE UPDATE OF event_id, session_id, person_id ON session_speakers WHEN NEW.event_id <> OLD.event_id OR NEW.session_id <> OLD.session_id OR NOT (NEW.person_id LIKE 'retained-participant-%' AND profile_status = 'archived' AND participant_retention_completed_at IS NULL AND EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker')) BEGIN SELECT RAISE(ABORT, 'Session speaker relationship identity is immutable'); END";
  assert.throws(
    () =>
      validateEvidence(
        invertedFeaturedIdentityTrigger,
        speakerRelationshipIdentityGuardMigrations,
      ),
    /session-speaker identity trigger has the wrong protection contract/u,
  );

  const unscopedIdentityTrigger = remoteEvidence(
    speakerRelationshipIdentityGuardMigrations,
  );
  unscopedIdentityTrigger[2].results.find(
    ({ name }) => name === "session_speakers_identity_immutable",
  ).sql =
    "CREATE TRIGGER session_speakers_identity_immutable BEFORE UPDATE OF event_id, session_id, person_id ON session_speakers WHEN NEW.event_id <> OLD.event_id OR NEW.session_id <> OLD.session_id OR (NEW.person_id <> OLD.person_id AND NOT (NEW.person_id LIKE 'retained-participant-%' AND profile_status = 'archived' AND retained.last_operation_id = event.last_operation_id AND participant_retention_completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM event_public_site_references reference WHERE reference.kind = 'speaker' AND reference.record_id = OLD.person_id))) BEGIN SELECT RAISE(ABORT, 'Session speaker relationship identity is immutable'); END";
  assert.throws(
    () =>
      validateEvidence(
        unscopedIdentityTrigger,
        speakerRelationshipIdentityGuardMigrations,
      ),
    /session-speaker identity trigger has the wrong protection contract/u,
  );

  const invalidPublicSiteColumn = remoteEvidence();
  invalidPublicSiteColumn[8].results.find(
    ({ tableName, name }) =>
      tableName === "event_session_recordings" && name === "published_at",
  ).type = "TEXT";
  assert.throws(
    () => validateEvidence(invalidPublicSiteColumn, migrations),
    /event_session_recordings\.published_at is missing or has the wrong contract/u,
  );

  const missingPublicSiteForeignKey = remoteEvidence();
  missingPublicSiteForeignKey[9].results =
    missingPublicSiteForeignKey[9].results.filter(
      ({ tableName, table }) =>
        !(tableName === "event_session_recordings" && table === "sessions"),
    );
  assert.throws(
    () => validateEvidence(missingPublicSiteForeignKey, migrations),
    /event_session_recordings is missing its required foreign key \(session_id, event_id\)/u,
  );

  const splitCompositePublicSiteForeignKey = remoteEvidence();
  const splitComponent = splitCompositePublicSiteForeignKey[9].results.find(
    ({ tableName, table, from }) =>
      tableName === "event_session_recordings" &&
      table === "sessions" &&
      from === "event_id",
  );
  splitComponent.id += 100;
  splitComponent.seq = 0;
  assert.throws(
    () => validateEvidence(splitCompositePublicSiteForeignKey, migrations),
    /event_session_recordings is missing its required foreign key \(session_id, event_id\)/u,
  );

  const invalidManagedEmbedTheme = remoteEvidence();
  invalidManagedEmbedTheme[10].results[0].invalidCount = 1;
  assert.throws(
    () => validateEvidence(invalidManagedEmbedTheme, migrations),
    /managed programme embeds retain a missing or invalid theme/u,
  );

  const legacyReviewerRelation = remoteEvidence();
  legacyReviewerRelation[5].results.push({
    cid: 99,
    name: "imported_review_id",
    type: "TEXT",
    notnull: 0,
    dflt_value: null,
    pk: 0,
  });
  assert.throws(
    () => validateEvidence(legacyReviewerRelation, migrations),
    /retains redundant imported_review_id/u,
  );

  const staleUsageIndex = remoteEvidence();
  staleUsageIndex[2].results.find(
    ({ name }) => name === "idx_reviewer_ai_operations_assignment_usage",
  ).sql =
    "CREATE INDEX idx_reviewer_ai_operations_assignment_usage ON operation_jobs(event_id, json_extract(payload_json, '$.assignmentId'))";
  assert.throws(
    () => validateEvidence(staleUsageIndex, migrations),
    /assignment usage index does not cover the rolling window/u,
  );

  const invalidCleanupColumn = remoteEvidence();
  invalidCleanupColumn[1].results.find(
    ({ name }) => name === "cleanup_attempts",
  ).notnull = 0;
  assert.throws(
    () => validateEvidence(invalidCleanupColumn, migrations),
    /cleanup_attempts is missing or has the wrong contract/u,
  );

  const foreignKeyFailure = remoteEvidence();
  foreignKeyFailure[7].results.push({ table: "events", rowid: 1 });
  assert.throws(
    () => validateEvidence(foreignKeyFailure, migrations),
    /foreign_key_check returned violations/u,
  );
});

test("remote schema validation verifies deployed session participation decision columns", () => {
  const participationMigrations = [
    ...speakerRelationshipIdentityGuardMigrations,
    taskInstanceConfigurationSnapshotMigrationName,
    sessionParticipationDecisionsMigrationName,
  ];
  const evidence = remoteEvidence(participationMigrations);

  assert.doesNotThrow(() =>
    validateEvidence(evidence, participationMigrations),
  );

  evidence[12].results = evidence[12].results.filter(
    ({ name }) => name !== "participation_revision",
  );
  assert.throws(
    () => validateEvidence(evidence, participationMigrations),
    /session_speakers\.participation_revision is missing or has the wrong contract/u,
  );
});

test("confirmed public-speaker migration fails closed and invalidates pending public membership", async () => {
  const migration = await readFile(
    resolve(
      repositoryRoot,
      "migrations",
      publicSpeakerConfirmationGuardMigrationName,
    ),
    "utf8",
  );
  assert.match(
    migration,
    /CREATE TABLE migration_0042_featured_speaker_guard/u,
  );
  assert.match(
    migration,
    /published_featured_speakers_must_be_confirmed INTEGER NOT NULL/u,
  );
  assert.match(
    migration,
    /INSERT INTO event_changes[\s\S]*migration-0042-public-speaker-eligibility[\s\S]*participation_status = 'pending'/u,
  );
  assert.doesNotMatch(migration, /^SELECT RAISE\(/mu);
});

test("session-speaker identity migration makes relationship identity immutable", async () => {
  const migration = await readFile(
    resolve(
      repositoryRoot,
      "migrations",
      speakerRelationshipIdentityGuardMigrationName,
    ),
    "utf8",
  );
  assert.match(
    migration,
    /CREATE TRIGGER session_speakers_identity_immutable/u,
  );
  assert.match(
    migration,
    /BEFORE UPDATE OF event_id, session_id, person_id ON session_speakers/u,
  );
  assert.match(migration, /NEW\.person_id <> OLD\.person_id/u);
  assert.match(migration, /NEW\.person_id LIKE 'retained-participant-%'/u);
  assert.match(migration, /retained\.id = NEW\.person_id/u);
  assert.match(
    migration,
    /retained\.last_operation_id = event\.last_operation_id/u,
  );
  assert.match(migration, /event\.id = OLD\.event_id/u);
  assert.match(migration, /participant_retention_completed_at IS NULL/u);
  assert.match(
    migration,
    /NOT EXISTS \(\s*SELECT 1 FROM event_public_site_references reference/u,
  );
  assert.match(migration, /reference\.event_id = OLD\.event_id/u);
  assert.match(migration, /reference\.record_id = OLD\.person_id/u);
  assert.match(
    migration,
    /Session speaker relationship identity is immutable/u,
  );
  assert.doesNotMatch(migration, /^SELECT RAISE\(/mu);
});

test("release state permits only the clean tested checkout", () => {
  const valid = {
    headRevision: "3907860a49f16b7245219083efd0acb71da4ae88",
    workflowRevision: "3907860a49f16b7245219083efd0acb71da4ae88",
    worktreeStatus: "",
  };
  assert.deepEqual(validateReleaseStateEvidence(valid), []);
  assert.deepEqual(
    validateReleaseStateEvidence({
      ...valid,
      worktreeStatus: " M app/root.tsx",
    }),
    ["The release checkout contains uncommitted or untracked files."],
  );
  assert.deepEqual(
    validateReleaseStateEvidence({
      ...valid,
      workflowRevision: "2cf56fc2f0bf9fd6f7466ce2bca99a4dec7bb14f",
    }),
    ["The release checkout does not match the workflow commit."],
  );
  assert.deepEqual(
    validateReleaseStateEvidence({
      ...valid,
      headRevision: "not-a-revision",
      workflowRevision: "",
    }),
    ["The release checkout HEAD is not a full Git revision."],
  );
});

test("production smoke validation requires the exact deployed source", () => {
  const health = {
    ok: true,
    service: "program-cue",
    environment: "production",
    sourceRevision: "2cf56fc",
  };
  assert.doesNotThrow(() => validateProductionHealth(health, "2cf56fc"));
  assert.throws(
    () => validateProductionHealth(health, "d4edbe0"),
    /did not report the deployed Program Cue source revision/u,
  );
});

test("release refuses missing or blank deployment credentials before any step", () => {
  const credentials = {
    CLOUDFLARE_API_TOKEN: "test-token",
    CLOUDFLARE_ACCOUNT_ID: "test-account",
  };
  for (const key of Object.keys(credentials)) {
    for (const value of [undefined, "", " \t "]) {
      assert.throws(() => releaseSteps({ ...credentials, [key]: value }), {
        message: `Production release requires ${key}.`,
      });
    }
  }
  assert.throws(() => releaseSteps({}), {
    message:
      "Production release requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.",
  });
});

test("only remote release children inherit deployment credentials", async () => {
  const environment = {
    CLOUDFLARE_API_TOKEN: "dummy-token",
    CLOUDFLARE_ACCOUNT_ID: "dummy-account",
    GITHUB_SHA: "revision",
  };
  const remote = new Set(["deploy:secrets", "deploy:ledger", "deploy:release"]);
  // Exercise the real process runner without invoking a build or a deployment.
  const probes = releaseSteps(environment).map(({ args, env }) => ({
    command: process.execPath,
    label: `credential probe for ${args.join(" ")}`,
    env,
    args: [
      "-e",
      `
        const assert = require("node:assert/strict");
        const remote = process.argv[1] === "remote";
        assert.equal(process.env.GITHUB_SHA, "revision");
        assert.ok(process.env.CLOUDFLARE_API_TOKEN === (remote ? "dummy-token" : undefined));
        assert.ok(process.env.CLOUDFLARE_ACCOUNT_ID === (remote ? "dummy-account" : undefined));
      `,
      remote.has(args[1]) ? "remote" : "local",
    ],
  }));
  const result = await runSequence("release environment check", probes, {
    env: environment,
  });
  assert.equal(result.code, 0);
});

test("repository release commands and workflows enforce the ordered gates", async () => {
  const packageJson = JSON.parse(
    await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
  );
  assert.equal(packageJson.scripts.deploy, "node scripts/run-release.mjs");
  const steps = releaseSteps({
    CLOUDFLARE_API_TOKEN: "test-only",
    CLOUDFLARE_ACCOUNT_ID: "test-account",
    GITHUB_SHA: "revision",
  });
  assert.deepEqual(
    steps.map(({ args, env }) => [
      args.join(" "),
      env.CLOUDFLARE_API_TOKEN,
      env.CLOUDFLARE_ACCOUNT_ID,
    ]),
    [
      ["scripts/migration-manifest.mjs --release", undefined, undefined],
      ["run check", undefined, undefined],
      ["run deploy:check", undefined, undefined],
      ["run deploy:state", undefined, undefined],
      ["run deploy:secrets", "test-only", "test-account"],
      ["run deploy:ledger", "test-only", "test-account"],
      ["run deploy:release", "test-only", "test-account"],
      ["run deploy:smoke", undefined, undefined],
    ],
  );
  assert.ok(steps.every(({ env }) => env.GITHUB_SHA === "revision"));
  assert.equal(
    packageJson.scripts["deploy:release"],
    "node scripts/deploy-production.mjs",
  );
  // Remote migrations run only inside the maintenance-bracketed release.
  for (const [name, command] of Object.entries(packageJson.scripts)) {
    assert.doesNotMatch(
      command,
      /migrations apply\b.*--remote/u,
      `${name} must not apply remote migrations outside the release`,
    );
  }
  assert.equal(packageJson.scripts["deploy:cutover"], undefined);
  assert.equal(packageJson.engines.node, ">=24.11.0");

  const coreWorkflow = await readFile(
    resolve(repositoryRoot, ".github/workflows/ci.yml"),
    "utf8",
  );
  assert.match(coreWorkflow, /pull_request:/u);
  assert.match(coreWorkflow, /npm run check:core/u);
  assert.match(coreWorkflow, /dependency-audit:/u);
  assert.match(coreWorkflow, /run: npm run security:dependencies/u);
  const coreWorkflowConfig = parseYaml(coreWorkflow);
  for (const jobName of ["dependency-audit", "core", "browser"]) {
    const setupNode = coreWorkflowConfig.jobs[jobName].steps.find(
      (step) =>
        typeof step.uses === "string" &&
        step.uses.startsWith("actions/setup-node@"),
    );
    assert.equal(setupNode?.with?.["node-version"], "24.11.0");
  }

  const browserSteps = coreWorkflowConfig.jobs.browser.steps;
  const browserGate = browserSteps.find(
    (step) => step.run === "npm run check:browser:pr",
  );
  assert.deepEqual(browserGate?.env, { PROGRAM_CUE_E2E_SHARDS: "1" });

  const browserDiagnostics = browserSteps.find(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/upload-artifact@"),
  );
  assert.equal(
    browserDiagnostics?.uses,
    "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
  );
  assert.equal(browserDiagnostics?.if, `\${{ failure() }}`);
  assert.deepEqual(browserDiagnostics?.with?.path.trim().split(/\s+/u), [
    "test-results/",
    "playwright-report/",
    "~/.config/.wrangler/logs/",
  ]);
  assert.equal(browserDiagnostics?.with?.["if-no-files-found"], "warn");
  assert.equal(browserDiagnostics?.with?.["include-hidden-files"], true);
  assert.equal(browserDiagnostics?.with?.["retention-days"], 7);

  const checkRunner = await readFile(
    resolve(repositoryRoot, "scripts/run-checks.mjs"),
    "utf8",
  );
  assert.match(
    checkRunner,
    /if \(mode === "--full"\)[\s\S]*\["run", "security:dependencies"\]/u,
  );
  assert.match(
    checkRunner,
    /if \(!quick\)[\s\S]*\["scripts\/run-evaluation-e2e\.mjs"\]/u,
  );
  assert.match(checkRunner, /\["scripts\/check-module-boundaries\.mjs"\]/u);

  const quickPlaywrightConfig = await readFile(
    resolve(repositoryRoot, "playwright.quick.config.ts"),
    "utf8",
  );
  assert.match(
    quickPlaywrightConfig,
    /evaluation-public-application\\\.spec\\\.ts/u,
  );

  const pullRequestBrowserRunner = await readFile(
    resolve(repositoryRoot, "scripts/run-pr-browser-checks.mjs"),
    "utf8",
  );
  assert.match(
    pullRequestBrowserRunner,
    /\["scripts\/run-evaluation-e2e\.mjs"\]/u,
  );
  assert.match(pullRequestBrowserRunner, /PROGRAM_CUE_E2E_SKIP_BUILD: "1"/u);

  const releaseWorkflow = await readFile(
    resolve(repositoryRoot, ".github/workflows/release.yml"),
    "utf8",
  );
  const releaseWorkflowConfig = parseYaml(releaseWorkflow);
  const job = releaseWorkflowConfig.jobs.release;
  assert.equal(releaseWorkflowConfig.env, undefined);
  assert.equal(job.env, undefined);
  for (const step of job.steps) {
    for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
      assert.equal(
        step.env?.[key],
        step.run === "npm run deploy" ? `\${{ secrets.${key} }}` : undefined,
      );
    }
  }
  const releaseSetupNode = releaseWorkflowConfig.jobs.release.steps.find(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/setup-node@"),
  );
  assert.match(releaseWorkflow, /run: npm run deploy$/mu);
  assert.equal(releaseSetupNode?.with?.["node-version"], "24.11.0");
  assert.doesNotMatch(releaseWorkflow, /npm run deploy:/u);

  const deployProduction = await readFile(
    resolve(repositoryRoot, "scripts/deploy-production.mjs"),
    "utf8",
  );
  assert.match(deployProduction, /readValidatedReleaseRevision/u);
  assert.match(deployProduction, /readValidatedReleaseMigrations/u);
});
