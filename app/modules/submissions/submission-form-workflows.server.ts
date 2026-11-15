import { z } from "zod";
import { requireValue } from "~/lib/required-value";
import { findSessionFormatConfiguration } from "~/modules/events/event-configuration";
import type { Viewer } from "~/platform/auth/authorize.server";
import {
  ApplicantSessionService,
  requireApplicantPepper,
} from "./applicant-session.server";
import { SubmissionStateError } from "./submission-repository.server";
import {
  DEFAULT_FORM_SCHEMA,
  routingSchema,
  type SaveFormInput,
  saveFormSchema,
} from "./submission-schema";
import {
  getConfiguredSessionFormatSnapshotD1,
  getConfiguredSessionFormats,
  projectCommand,
  projectIntentCommand,
  type SubmissionContext,
} from "./submission-service-foundation.server";

export async function getFormEventTimezone(
  context: SubmissionContext,
  viewer: Viewer,
) {
  await context.airtable.assertReadable(viewer);
  const event = await context.env.DB.prepare(
    "SELECT timezone FROM events WHERE id = ? AND organisation_id = ?",
  )
    .bind(viewer.eventId, viewer.organisationId)
    .first<{ timezone: string }>();
  if (!event)
    throw new Response("This event could not be found.", { status: 404 });
  return event.timezone;
}

export async function getAdminWorkspace(
  context: SubmissionContext,
  viewer: Viewer,
  formId?: string,
) {
  await context.airtable.assertReadable(viewer);
  return context.repository.getAdminWorkspace(
    viewer.organisationId,
    viewer.eventId,
    formId,
  );
}

export async function listAdminForms(
  context: SubmissionContext,
  viewer: Viewer,
) {
  await context.airtable.assertReadable(viewer);
  const forms = await context.env.DB.prepare(
    `SELECT form.id, form.name, form.kind, form.status,
            form.public_slug AS publicSlug,
            MAX(CASE WHEN version.status = 'published' THEN version.version_number END) AS publishedVersion
       FROM form_definitions form
       JOIN events event ON event.id = form.event_id AND event.organisation_id = ?
       LEFT JOIN form_versions version
         ON version.form_id = form.id AND version.event_id = form.event_id
      WHERE form.event_id = ? AND form.status <> 'archived'
      GROUP BY form.id
      ORDER BY form.updated_at DESC, form.name`,
  )
    .bind(viewer.organisationId, viewer.eventId)
    .all<{
      id: string;
      name: string;
      kind: "submission" | "direct_session";
      status: string;
      publicSlug: string;
      publishedVersion: number | null;
    }>();
  return forms.results;
}

export async function getLatestPublishedFormSlug(
  context: SubmissionContext,
  viewer: Pick<Viewer, "organisationId" | "eventId">,
) {
  await context.airtable.assertReadable(viewer);
  const form = await context.env.DB.prepare(
    `SELECT form.public_slug AS publicSlug
       FROM form_definitions form
       JOIN events event
         ON event.id = form.event_id AND event.organisation_id = ?
      WHERE form.event_id = ? AND form.status = 'published'
      ORDER BY form.updated_at DESC, form.id
      LIMIT 1`,
  )
    .bind(viewer.organisationId, viewer.eventId)
    .first<{ publicSlug: string }>();
  return form?.publicSlug ?? null;
}

export function defaultFormInput(
  accessMode: SaveFormInput["accessMode"],
  tracks: Array<{ id: string; name: string }>,
  formats: Array<{ key: string; label: string }>,
): SaveFormInput {
  const schema = structuredClone(DEFAULT_FORM_SCHEMA);
  const trackField = requireValue(
    schema.fields.find((field) => field.id === "category"),
    'Required schema.fields.find((field) => field.id === "category") is unavailable.',
  );
  trackField.options = tracks.map((track) => track.name);
  const formatField = requireValue(
    schema.fields.find((field) => field.id === "format"),
    'Required schema.fields.find((field) => field.id === "format") is unavailable.',
  );
  formatField.options = formats.map((format) => format.label);
  return {
    name: "Call for Speakers",
    kind: "submission",
    publicSlug: "call-for-speakers",
    openDate: null,
    closeDate: null,
    submissionLimit: null,
    perPersonSubmissionLimit: null,
    minSpeakers: 1,
    maxSpeakers: 4,
    accessMode,
    accessPassword: "",
    schema,
    routing: {
      categories: {},
      trackIds: Object.fromEntries(
        tracks.map((track) => [track.name, track.id]),
      ),
      trackNames: Object.fromEntries(
        tracks.map((track) => [track.id, track.name]),
      ),
      formatKeys: Object.fromEntries(
        formats.map((format) => [format.label, format.key]),
      ),
      teamNames: {},
      directSessionDurationMinutes: null,
      passwordHash: null,
    },
  };
}

export async function getDefaultFormInput(
  context: SubmissionContext,
  viewer: Viewer,
) {
  await context.airtable.assertReadable(viewer);
  const [event, tracks, formats] = await Promise.all([
    context.env.DB.prepare(
      `SELECT submission_access_mode AS accessMode
         FROM events
        WHERE id = ? AND organisation_id = ?`,
    )
      .bind(viewer.eventId, viewer.organisationId)
      .first<{ accessMode: SaveFormInput["accessMode"] }>(),
    listRoutingTracks(context, viewer),
    getConfiguredSessionFormats(context, viewer),
  ]);
  if (!event)
    throw new Response("This event could not be found.", { status: 404 });
  return defaultFormInput(event.accessMode, tracks, formats);
}

export async function saveForm(
  context: SubmissionContext,
  viewer: Viewer,
  rawInput: unknown,
  operation?: {
    operationId: string;
    formId: string;
    versionId: string;
    auditId: string;
  },
) {
  if (operation) {
    const recovered = await context.env.DB.prepare(
      `SELECT form.id
         FROM form_definitions form
         JOIN events event
           ON event.id = form.event_id AND event.organisation_id = ?
        WHERE form.id = ? AND form.event_id = ?
          AND form.last_operation_id = ?
          AND EXISTS (
            SELECT 1 FROM form_versions version
             WHERE version.id = ? AND version.form_id = form.id
               AND version.event_id = form.event_id
          )`,
    )
      .bind(
        viewer.organisationId,
        operation.formId,
        viewer.eventId,
        operation.operationId,
        operation.versionId,
      )
      .first<{ id: string }>();
    if (recovered) return recovered.id;
    return projectIntentCommand(
      context,
      viewer,
      "submission.form.save",
      operation.operationId,
      rawInput,
      () => saveFormD1(context, viewer, rawInput, operation),
    );
  }
  return projectCommand(context, viewer, "submission.form.save", rawInput, () =>
    saveFormD1(context, viewer, rawInput),
  );
}

async function saveFormD1(
  context: SubmissionContext,
  viewer: Viewer,
  rawInput: unknown,
  operation?: {
    operationId: string;
    formId: string;
    versionId: string;
    auditId: string;
  },
) {
  const input = saveFormSchema.parse(rawInput);
  const categoryField = requireValue(
    input.schema.fields.find((field) => field.id === "category"),
    'Required input.schema.fields.find( (field) => field.id === "category", ) is unavailable.',
  );
  const configuredTracks = await listRoutingTracks(context, viewer);
  const tracksByName = new Map<string, Array<{ id: string; name: string }>>();
  for (const track of configuredTracks) {
    tracksByName.set(track.name, [
      ...(tracksByName.get(track.name) ?? []),
      track,
    ]);
  }
  const selectedTracks = categoryField.options.map((name) => {
    const matches = tracksByName.get(name) ?? [];
    if (matches.length !== 1) {
      throw new SubmissionStateError(
        matches.length === 0
          ? `Track “${name}” is not configured for this event.`
          : `Track name “${name}” is ambiguous. Give every event track a unique name before using it in a form.`,
      );
    }
    return requireValue(matches[0], "Required matches[0] is unavailable.");
  });
  if (
    selectedTracks.length !== configuredTracks.length ||
    selectedTracks.some(
      (track, index) => track.id !== configuredTracks[index]?.id,
    )
  ) {
    throw new SubmissionStateError(
      "The form track choices must match the current Event Setup tracks. Refresh the form before saving.",
    );
  }
  const { formats: configuredFormats } =
    await getConfiguredSessionFormatSnapshotD1(context, viewer);
  const formatField = requireValue(
    input.schema.fields.find((field) => field.id === "format"),
    'Required input.schema.fields.find( (field) => field.id === "format", ) is unavailable.',
  );
  let resolvedKeys: string[];
  try {
    resolvedKeys = formatField.options.map((option) => {
      const configured = findSessionFormatConfiguration(
        configuredFormats,
        option,
      );
      if (!configured) {
        throw new SubmissionStateError(
          `Session format “${option}” is not configured for this event.`,
        );
      }
      return configured.key;
    });
  } catch (error) {
    if (error instanceof SubmissionStateError) throw error;
    throw new SubmissionStateError(
      error instanceof Error
        ? error.message
        : "The form has invalid session-format configuration.",
    );
  }
  if (new Set(resolvedKeys).size !== resolvedKeys.length) {
    throw new SubmissionStateError(
      "Session-format options must map to distinct event formats.",
    );
  }
  if (
    resolvedKeys.length !== configuredFormats.length ||
    resolvedKeys.some(
      (formatKey, index) => formatKey !== configuredFormats[index]?.key,
    )
  ) {
    throw new SubmissionStateError(
      "The form format choices must match the current Event Setup formats. Refresh the form before saving.",
    );
  }
  let passwordHash: string | null = null;
  if (input.accessMode === "password_protected") {
    if (input.accessPassword) {
      passwordHash = await ApplicantSessionService.hashPassword(
        input.accessPassword,
        requireApplicantPepper(context.env),
      );
    } else if (input.id) {
      const existing = await context.repository.getAdminWorkspace(
        viewer.organisationId,
        viewer.eventId,
        input.id,
      );
      if (!existing) throw new Response("Form not found", { status: 404 });
      passwordHash = existing.draftVersion.routing.passwordHash;
      if (!passwordHash) {
        throw new SubmissionStateError(
          "Set an access password before saving this password-protected form.",
        );
      }
    }
  }
  const configuredTeamIds = [
    ...new Set(Object.values(input.routing.categories)),
  ];
  let teamNames: Record<string, string> = {};
  if (configuredTeamIds.length) {
    const teams = await context.env.DB.prepare(
      `SELECT team.id, team.name
         FROM evaluation_teams team
         JOIN events event
           ON event.id = team.event_id AND event.organisation_id = ?
        WHERE team.event_id = ? AND team.status = 'active'
          AND team.id IN (SELECT value FROM json_each(?))`,
    )
      .bind(
        viewer.organisationId,
        viewer.eventId,
        JSON.stringify(configuredTeamIds),
      )
      .all<{ id: string; name: string }>();
    if (teams.results.length !== configuredTeamIds.length) {
      throw new SubmissionStateError(
        "Every track route must reference an active evaluation team in this event.",
      );
    }
    teamNames = Object.fromEntries(
      teams.results.map((team) => [team.id, team.name]),
    );
  }
  const routing = routingSchema.parse({
    ...input.routing,
    trackIds: Object.fromEntries(
      selectedTracks.map((track) => [track.name, track.id]),
    ),
    trackNames: Object.fromEntries(
      selectedTracks.map((track) => [track.id, track.name]),
    ),
    formatKeys: Object.fromEntries(
      formatField.options.map((label, index) => [label, resolvedKeys[index]]),
    ),
    teamNames,
    passwordHash,
  });
  const saved = { ...input, routing };
  if (!input.id)
    return context.repository.createForm(
      viewer.organisationId,
      viewer.eventId,
      viewer.personId,
      saved,
      operation,
    );
  await context.repository.saveForm(
    viewer.organisationId,
    viewer.eventId,
    viewer.personId,
    input.id,
    saved,
    operation
      ? {
          operationId: operation.operationId,
          auditId: operation.auditId,
        }
      : undefined,
  );
  return input.id;
}

export async function publishForm(
  context: SubmissionContext,
  viewer: Viewer,
  formId: string,
  formRevision: unknown,
  draftRevision: unknown,
  operation?: {
    operationId: string;
    nextVersionId: string;
    auditId: string;
  },
) {
  if (operation) {
    const recovered = await context.env.DB.prepare(
      `SELECT form.id
         FROM form_definitions form
         JOIN events event
           ON event.id = form.event_id AND event.organisation_id = ?
        WHERE form.id = ? AND form.event_id = ?
          AND form.status = 'published' AND form.last_operation_id = ?
          AND EXISTS (
            SELECT 1 FROM form_versions next_draft
             WHERE next_draft.id = ? AND next_draft.form_id = form.id
               AND next_draft.event_id = form.event_id
               AND next_draft.status = 'draft'
          )`,
    )
      .bind(
        viewer.organisationId,
        formId,
        viewer.eventId,
        operation.operationId,
        operation.nextVersionId,
      )
      .first();
    if (recovered) return;
    return projectIntentCommand(
      context,
      viewer,
      "submission.form.publish",
      operation.operationId,
      { formId, formRevision, draftRevision },
      () =>
        publishFormD1(
          context,
          viewer,
          formId,
          formRevision,
          draftRevision,
          operation,
        ),
    );
  }
  return projectCommand(
    context,
    viewer,
    "submission.form.publish",
    { formId, formRevision, draftRevision },
    () => publishFormD1(context, viewer, formId, formRevision, draftRevision),
  );
}

async function publishFormD1(
  context: SubmissionContext,
  viewer: Viewer,
  formId: string,
  formRevision: unknown,
  draftRevision: unknown,
  operation?: {
    operationId: string;
    nextVersionId: string;
    auditId: string;
  },
) {
  const parsedFormRevision = z.coerce
    .number()
    .int()
    .positive()
    .parse(formRevision);
  const parsedDraftRevision = z.coerce
    .number()
    .int()
    .positive()
    .parse(draftRevision);
  const workspace = await context.repository.getAdminWorkspace(
    viewer.organisationId,
    viewer.eventId,
    formId,
  );
  if (!workspace) throw new Response("Form not found", { status: 404 });
  if (
    workspace.accessMode === "password_protected" &&
    !workspace.draftVersion.routing.passwordHash
  ) {
    throw new SubmissionStateError(
      "Set and save an access password before publishing this form.",
    );
  }
  const trackField = requireValue(
    workspace.draftVersion.schema.fields.find(
      (field) => field.id === "category",
    ),
    'Required workspace.draftVersion.schema.fields.find( (field) => field.id === "category", ) is unavailable.',
  );
  if (trackField.options.length === 0) {
    throw new SubmissionStateError(
      "Configure at least one selectable event track before publishing this form.",
    );
  }
  const mappedTrackIds = trackField.options.map((trackName) => {
    const trackId = workspace.draftVersion.routing.trackIds[trackName];
    if (
      !trackId ||
      workspace.draftVersion.routing.trackNames[trackId] !== trackName
    ) {
      throw new SubmissionStateError(
        "The form's track identities are incomplete. Save the form again before publishing.",
      );
    }
    return trackId;
  });
  const currentTracks = await context.env.DB.prepare(
    `SELECT track.id, track.name
       FROM tracks track
       JOIN events event
         ON event.id = track.event_id AND event.organisation_id = ?
      WHERE track.event_id = ?
      ORDER BY track.position, track.name, track.id`,
  )
    .bind(viewer.organisationId, viewer.eventId)
    .all<{ id: string; name: string }>();
  if (
    currentTracks.results.length !== mappedTrackIds.length ||
    currentTracks.results.some(
      (track, index) =>
        mappedTrackIds[index] !== track.id ||
        workspace.draftVersion.routing.trackNames[track.id] !== track.name,
    )
  ) {
    throw new SubmissionStateError(
      "An event track changed after this form draft was saved. Save the form again before publishing.",
    );
  }
  const formatSnapshot = await getConfiguredSessionFormatSnapshotD1(
    context,
    viewer,
  );
  const formatField = workspace.draftVersion.schema.fields.find(
    (field) => field.id === "format",
  );
  if (!formatField) {
    throw new SubmissionStateError(
      "This form draft is missing its protected session-format field.",
    );
  }
  const resolvedKeys = formatField.options.map((option) => {
    const key = workspace.draftVersion.routing.formatKeys?.[option];
    if (!key) {
      throw new SubmissionStateError(
        "The form's session-format identities are incomplete. Save the form again before publishing.",
      );
    }
    const configured = formatSnapshot.formats.find(
      (format) => format.key === key,
    );
    if (!configured) {
      throw new SubmissionStateError(
        `Session format “${option}” is not configured for this event.`,
      );
    }
    if (configured.label !== option) {
      throw new SubmissionStateError(
        `Session format “${option}” changed after this form draft was saved. Save the synchronized form before publishing.`,
      );
    }
    return key;
  });
  if (new Set(resolvedKeys).size !== resolvedKeys.length) {
    throw new SubmissionStateError(
      "Session-format options must map to distinct event formats.",
    );
  }
  if (
    resolvedKeys.length !== formatSnapshot.formats.length ||
    resolvedKeys.some(
      (formatKey, index) => formatKey !== formatSnapshot.formats[index]?.key,
    )
  ) {
    throw new SubmissionStateError(
      "The form format choices no longer match Event Setup. Save the synchronized form before publishing.",
    );
  }
  const expectedSessionFormatsJson = formatSnapshot.serialized;
  const expectedTracksJson = JSON.stringify(
    currentTracks.results.map((track) => ({
      id: track.id,
      name: track.name,
    })),
  );
  const configuredTeamIds = [
    ...new Set(Object.values(workspace.draftVersion.routing.categories)),
  ];
  if (configuredTeamIds.length) {
    const teams = await context.env.DB.prepare(
      `SELECT id, name FROM evaluation_teams
        WHERE event_id = ? AND status = 'active'
          AND id IN (SELECT value FROM json_each(?))`,
    )
      .bind(viewer.eventId, JSON.stringify(configuredTeamIds))
      .all<{ id: string; name: string }>();
    if (teams.results.length !== configuredTeamIds.length) {
      throw new SubmissionStateError(
        "Every track route must reference an active evaluation team in this event.",
      );
    }
    const names = new Map(teams.results.map((team) => [team.id, team.name]));
    for (const teamId of configuredTeamIds) {
      if (
        workspace.draftVersion.routing.teamNames[teamId] !== names.get(teamId)
      ) {
        throw new SubmissionStateError(
          "A routed evaluation team changed after this form draft was saved. Save the form again before publishing.",
        );
      }
    }
  }
  await context.repository.publishForm(
    viewer.organisationId,
    viewer.eventId,
    viewer.personId,
    formId,
    parsedFormRevision,
    parsedDraftRevision,
    operation,
    expectedSessionFormatsJson,
    expectedTracksJson,
  );
}

export async function listRoutingTeams(
  context: SubmissionContext,
  viewer: Viewer,
) {
  await context.airtable.assertReadable(viewer);
  const teams = await context.env.DB.prepare(
    `SELECT team.id, team.name
       FROM evaluation_teams team
       JOIN events event ON event.id = team.event_id AND event.organisation_id = ?
      WHERE team.event_id = ? AND team.status = 'active'
      ORDER BY team.name, team.id`,
  )
    .bind(viewer.organisationId, viewer.eventId)
    .all<{ id: string; name: string }>();
  return teams.results;
}

export async function listRoutingTracks(
  context: SubmissionContext,
  viewer: Viewer,
) {
  await context.airtable.assertReadable(viewer);
  const tracks = await context.env.DB.prepare(
    `SELECT track.id, track.name
       FROM tracks track
       JOIN events event ON event.id = track.event_id AND event.organisation_id = ?
      WHERE track.event_id = ?
      ORDER BY track.position, track.name, track.id`,
  )
    .bind(viewer.organisationId, viewer.eventId)
    .all<{ id: string; name: string }>();
  return tracks.results;
}
