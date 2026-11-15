import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eventLocalTimeEpoch } from "~/lib/schedule-time";
import { EvaluationService } from "~/modules/evaluations/evaluation-service.server";
import { ScheduleService } from "~/modules/schedule/schedule-service.server";
import {
  prepareScheduleServiceTest,
  scheduleTestEnv,
} from "~/modules/schedule/schedule-service-test-fixture";
import type { Viewer } from "~/platform/auth/authorize.server";
import { ensureDemoData } from "~/platform/demo/seed.server";
import { AiAssistantService } from "./ai-assistant-service.server";
import { AiToolValidationError } from "./ai-tool-execution";
import type { AiProposalPreview } from "./ai-types";

const admin: Viewer = {
  personId: "person-demo-admin",
  name: "Olivia Bennett",
  email: "olivia@example.com",
  role: "administrator",
  organisationId: "org-future-events",
  eventId: "evt-foe-2025",
  demo: true,
};

const providerConfiguration = {
  apiKey: "test-openai-key-with-more-than-twenty-characters",
  model: "gpt-5.6-terra",
};

function providerJson(value: unknown) {
  return new Response(JSON.stringify(value), {
    headers: {
      "content-type": "application/json",
      "x-request-id": "openai-request-test",
    },
  });
}

function toolResponse(name: string, args: Record<string, unknown>) {
  const id = crypto.randomUUID();
  return providerJson({
    id,
    model: providerConfiguration.model,
    status: "completed",
    output: [
      {
        type: "function_call",
        id: `fc-${id}`,
        call_id: `call-${id}`,
        name,
        arguments: JSON.stringify(args),
      },
    ],
  });
}

function textResponse(text: string) {
  const id = crypto.randomUUID();
  return providerJson({
    id,
    model: providerConfiguration.model,
    status: "completed",
    output: [
      {
        type: "message",
        id: `message-${id}`,
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
  });
}

async function proposeWith(
  runtime: CloudflareEnvironment,
  name: string,
  args: Record<string, unknown>,
) {
  const service = new AiAssistantService(runtime, {
    providerConfiguration,
    fetcher: vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(toolResponse(name, args))
      .mockResolvedValueOnce(
        textResponse("I saved one preview. Nothing has executed."),
      ),
  });
  const result = await service.ask(admin, `Prepare a ${name} preview.`);
  expect(result.proposals).toHaveLength(1);
  return { service, proposal: result.proposals[0] as AiProposalPreview };
}

function change(proposal: AiProposalPreview, field: string) {
  return proposal.changes.find((candidate) => candidate.field === field);
}

const roundId = "assistant-fidelity-round";
const recommendationChoices = [
  { id: "advance", label: "Advance" },
  { id: "hold", label: "Hold" },
];
const criteria = [
  {
    id: "assistant-fidelity-relevance",
    name: "Relevance",
    description: "Fit for the programme.",
    inputType: "scale_5" as const,
    options: [],
    weightPercent: 60,
    required: true,
    position: 0,
  },
  {
    id: "assistant-fidelity-clarity",
    name: "Clarity",
    description: "Clear learning outcome.",
    inputType: "scale_5" as const,
    options: [],
    weightPercent: 40,
    required: true,
    position: 1,
  },
];

async function blindedRound() {
  const evaluation = new EvaluationService(
    env as unknown as CloudflareEnvironment,
  );
  await env.DB.prepare("DELETE FROM evaluation_plans WHERE event_id = ?")
    .bind(admin.eventId)
    .run();
  await evaluation.savePlan(admin, {
    revision: 0,
    name: "Assistant fidelity plan",
    status: "active",
    rounds: [
      {
        id: roundId,
        name: "Blind abstract review",
        opensAt: "2020-08-01T09:00:00.000Z",
        closesAt: "2099-10-15T17:00:00.000Z",
        anonymous: true,
        recommendationChoices,
        criteria,
      },
    ],
  });
  const round = (await evaluation.getAdminWorkspace(admin)).plan?.rounds.find(
    (candidate) => candidate.id === roundId,
  );
  if (!round) throw new Error("The blinded fixture round was not saved.");
  return round;
}

async function storedRound() {
  return env.DB.prepare(
    `SELECT name, blinded_reviewing AS blinded, opens_at AS opensAt,
            closes_at AS closesAt,
            recommendation_choices_json AS recommendationChoicesJson
       FROM evaluation_rounds WHERE id = ? AND event_id = ?`,
  )
    .bind(roundId, admin.eventId)
    .first<{
      name: string;
      blinded: number;
      opensAt: number;
      closesAt: number;
      recommendationChoicesJson: string;
    }>();
}

describe("assistant proposal previews apply only what they display", () => {
  beforeEach(async () => {
    await ensureDemoData(env as unknown as CloudflareEnvironment);
  });

  it("rejects a rubric proposal that tries to switch off blind review", async () => {
    const round = await blindedRound();
    const before = await storedRound();
    await expect(
      new AiAssistantService(env as unknown as CloudflareEnvironment, {
        providerConfiguration,
        fetcher: vi.fn<typeof fetch>().mockResolvedValueOnce(
          toolResponse("propose_rubric_update", {
            roundId,
            revision: round.revision,
            name: round.name,
            anonymous: false,
            closesAt: "2099-12-31T17:00:00.000Z",
            criteria,
          }),
        ),
      }).ask(admin, "Tighten the rubric."),
    ).rejects.toThrow(AiToolValidationError);
    const previews = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM audit_events
        WHERE event_id = ? AND action = 'assistant.proposal.previewed'
          AND json_extract(metadata_json, '$.toolName') = 'propose_rubric_update'`,
    )
      .bind(admin.eventId)
      .first<{ count: number }>();
    expect(previews?.count).toBe(0);
    await expect(storedRound()).resolves.toEqual(before);
  });

  it("shows every changed criterion attribute and preserves blind review, window and choices on approval", async () => {
    const round = await blindedRound();
    const before = await storedRound();
    const revised = [
      {
        ...criteria[0],
        description: "Directly serves the operations audience.",
        weightPercent: 70,
      },
      { ...criteria[1], weightPercent: 30 },
    ];
    const { service, proposal } = await proposeWith(
      env as unknown as CloudflareEnvironment,
      "propose_rubric_update",
      {
        roundId,
        revision: round.revision,
        name: "Blind abstract review",
        criteria: revised,
      },
    );
    expect(change(proposal, "Criterion 1")).toEqual({
      field: "Criterion 1",
      before:
        "Relevance · scale 5 · weight 60 · required · description: Fit for the programme.",
      after:
        "Relevance · scale 5 · weight 70 · required · description: Directly serves the operations audience.",
    });
    expect(change(proposal, "Criterion 2")).toMatchObject({
      before: expect.stringContaining("weight 40"),
      after: expect.stringContaining("weight 30"),
    });
    expect(change(proposal, "Scorecard version")).toEqual({
      field: "Scorecard version",
      before: `${round.scorecardId} v${round.scorecardVersion}`,
      after: `${roundId} v${round.scorecardId === roundId ? round.scorecardVersion + 1 : 1}`,
    });
    expect(change(proposal, "Due date")).toBeUndefined();
    expect(proposal.consequence).toContain("Blind review stays on");

    await service.approveProposal(admin, proposal.id, true);

    const after = await storedRound();
    expect(after).toEqual({ ...before, name: "Blind abstract review" });
    expect(JSON.parse(after!.recommendationChoicesJson)).toEqual(
      recommendationChoices,
    );
    const stored = await env.DB.prepare(
      `SELECT description, weight_percent AS weightPercent
         FROM evaluation_criteria
        WHERE event_id = ? AND round_id = ? ORDER BY position`,
    )
      .bind(admin.eventId, roundId)
      .all<{ description: string; weightPercent: number }>();
    expect(stored.results).toEqual([
      {
        description: "Directly serves the operations audience.",
        weightPercent: 70,
      },
      { description: "Clear learning outcome.", weightPercent: 30 },
    ]);
  });

  it("refuses a stored rubric proposal whose snapshot carries an undisplayed blind-review change", async () => {
    const round = await blindedRound();
    const before = await storedRound();
    const { service, proposal } = await proposeWith(
      env as unknown as CloudflareEnvironment,
      "propose_rubric_update",
      {
        roundId,
        revision: round.revision,
        name: round.name,
        criteria: [{ ...criteria[0], weightPercent: 50 }, criteria[1]],
      },
    );
    const stored = await env.DB.prepare(
      `SELECT id, metadata_json AS metadataJson FROM audit_events
        WHERE event_id = ? AND action = 'assistant.proposal.previewed'
          AND entity_id = ?`,
    )
      .bind(admin.eventId, proposal.id)
      .first<{ id: string; metadataJson: string }>();
    const tampered = JSON.parse(stored!.metadataJson) as {
      snapshot: Record<string, unknown>;
    };
    tampered.snapshot.anonymous = false;
    await env.DB.prepare(
      `INSERT INTO audit_events (
         id, actor_kind, origin, metadata_version, organisation_id, event_id,
         actor_person_id, actor_id, action, entity_type, entity_id,
         correlation_id, metadata_json, created_at
       )
       SELECT ?, actor_kind, origin, metadata_version, organisation_id,
              event_id, actor_person_id, actor_id, action, entity_type,
              entity_id, correlation_id, ?, created_at + 1
         FROM audit_events WHERE id = ?`,
    )
      .bind(crypto.randomUUID(), JSON.stringify(tampered), stored!.id)
      .run();

    await expect(
      service.approveProposal(admin, proposal.id, true),
    ).rejects.toThrow("contains invalid preview metadata");
    await expect(storedRound()).resolves.toEqual(before);
  });

  it("shows the submission limit that a form draft approval saves", async () => {
    const publicSlug = `assistant-limit-${crypto.randomUUID().slice(0, 8)}`;
    const { proposal } = await proposeWith(
      env as unknown as CloudflareEnvironment,
      "propose_form_draft",
      {
        name: "Limited call for speakers",
        publicSlug,
        closeDate: null,
        submissionLimit: 25,
        minSpeakers: 1,
        maxSpeakers: 3,
      },
    );
    expect(change(proposal, "Submission limit")).toEqual({
      field: "Submission limit",
      before: null,
      after: "25",
    });
  });

  it("shows the task type and dependencies that a task approval creates", async () => {
    const dependencyId = `assistant-dependency-${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO task_instances (
         id, event_id, target_type, target_id, title, task_type, impact,
         status, readiness_state, created_at, updated_at
       ) VALUES (?, ?, 'event', ?, 'Confirm venue capacity', 'checklist',
                 'medium', 'not_started', 'at_risk', unixepoch(), unixepoch())`,
    )
      .bind(dependencyId, admin.eventId, admin.eventId)
      .run();
    const { proposal } = await proposeWith(
      env as unknown as CloudflareEnvironment,
      "propose_task",
      {
        title: `Brief the room captains ${crypto.randomUUID()}`,
        description: "Share the confirmed capacity plan.",
        targetType: "event",
        targetId: admin.eventId,
        ownerPersonId: null,
        taskType: "administrator_only",
        impact: "medium",
        dueAt: null,
        dependencyIds: [dependencyId],
      },
    );
    expect(change(proposal, "Task type")?.after).toBe("administrator only");
    expect(change(proposal, "Depends on")?.after).toBe(
      "Confirm venue capacity",
    );
  });
});

describe("assistant schedule placement approval", () => {
  beforeEach(async () => {
    await prepareScheduleServiceTest();
  });

  async function placementPreview() {
    const schedules = new ScheduleService(scheduleTestEnv);
    const versionId = await schedules.createDraft(admin);
    const workspace = await schedules.getWorkspace(admin);
    const startsAt = eventLocalTimeEpoch(
      workspace.event.startsAt,
      workspace.event.timezone,
      9,
    );
    const prepared = await proposeWith(
      scheduleTestEnv,
      "propose_schedule_placement",
      {
        scheduleVersionId: versionId,
        scheduleRevision: workspace.version!.revision,
        sessionId: "schedule-test-one",
        roomId: "301a",
        startsAt,
        endsAt: startsAt + 3_600,
      },
    );
    return { ...prepared, versionId };
  }

  async function entryCount(versionId: string) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM schedule_entries
        WHERE event_id = ? AND schedule_version_id = ?
          AND session_id = 'schedule-test-one'`,
    )
      .bind(admin.eventId, versionId)
      .first<{ count: number }>();
    return row?.count;
  }

  it("refuses approval when deterministic warnings differ from the preview", async () => {
    const { service, proposal, versionId } = await placementPreview();
    expect(change(proposal, "Warnings")?.after).toBe(
      "No deterministic warnings",
    );
    expect(change(proposal, "Session status")).toEqual({
      field: "Session status",
      before: "unscheduled",
      after: "scheduled",
    });

    await env.DB.prepare(
      "UPDATE rooms SET capacity = 50 WHERE event_id = ? AND id = '301a'",
    )
      .bind(admin.eventId)
      .run();
    await expect(
      service.approveProposal(admin, proposal.id, true),
    ).rejects.toThrow(
      "The schedule conflicts for this placement changed after preview.",
    );
    expect(await entryCount(versionId)).toBe(0);

    await env.DB.prepare(
      "UPDATE rooms SET capacity = 300 WHERE event_id = ? AND id = '301a'",
    )
      .bind(admin.eventId)
      .run();
    await expect(
      service.approveProposal(admin, proposal.id, true),
    ).resolves.toMatchObject({
      kind: "domain",
      toolName: "propose_schedule_placement",
      replayed: false,
    });
    expect(await entryCount(versionId)).toBe(1);
  });
});
