import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommunicationService } from "~/modules/communications/communication-service.server";
import type { Viewer } from "~/platform/auth/authorize.server";
import { ensureDemoData } from "~/platform/demo/seed.server";
import {
  acquireEvaluationFixtureReset,
  EVALUATION_FIXTURE_RESET_OPERATION_ID,
} from "~/platform/evaluation/evaluation-fixture-reset-lock.server";
import {
  AiAssistantService,
  AiPermissionError,
} from "./ai-assistant-service.server";
import {
  cancelAiOperationLease,
  completeAiOperationLease,
  startAiOperationLease,
} from "./ai-operation-lease.server";
import { stageReminderSendProposal } from "./ai-proposal-executor-foundation.server";
import { listAssistantRunReports } from "./ai-run-report.server";
import { AiToolValidationError } from "./ai-tool-execution";
import {
  AiToolPermissionError,
  prepareReminderSendProposal,
} from "./ai-tools.server";

const admin: Viewer = {
  personId: "person-demo-admin",
  name: "Olivia Bennett",
  email: "olivia@example.com",
  role: "administrator",
  organisationId: "org-future-events",
  eventId: "evt-foe-2025",
  demo: true,
};

const evaluator: Viewer = {
  personId: "person-demo-evaluator",
  name: "Jordan Lee",
  email: "jordan.evaluator@example.com",
  role: "evaluator",
  organisationId: "org-future-events",
  eventId: "evt-foe-2025",
  demo: true,
};

const providerConfiguration = {
  apiKey: "test-openai-key-with-more-than-twenty-characters",
  model: "gpt-5.6-terra",
};

function evaluationEnvironment() {
  return new Proxy(env as unknown as CloudflareEnvironment, {
    get(target, property, receiver) {
      if (property === "APP_ENV") return "production";
      if (property === "DEMO_MODE") return "false";
      if (property === "EVALUATION_MODE") return "true";
      return Reflect.get(target, property, receiver);
    },
  });
}

function providerJson(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json",
      "x-request-id": "openai-request-test",
    },
  });
}

function toolResponse(
  name: string,
  args: Record<string, unknown>,
  id = crypto.randomUUID(),
) {
  return providerJson({
    id,
    model: providerConfiguration.model,
    status: "completed",
    output: [
      {
        type: "reasoning",
        id: `reasoning-${id}`,
        encrypted_content: "opaque-provider-reasoning-state",
      },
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

function textResponse(text: string, id = crypto.randomUUID()) {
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

beforeEach(async () => {
  await ensureDemoData(env as unknown as CloudflareEnvironment);
  await env.DB.prepare("DELETE FROM operation_jobs WHERE id = ?")
    .bind(EVALUATION_FIXTURE_RESET_OPERATION_ID)
    .run();
  await env.DB.prepare(
    `UPDATE organisation_ai_settings
        SET provider = 'openai', model = ?, revision = 1,
            last_updated_by_person_id = ?, updated_at = unixepoch()
      WHERE organisation_id = ?`,
  )
    .bind(providerConfiguration.model, admin.personId, admin.organisationId)
    .run();
});

async function reminderEnvironment() {
  const queued: unknown[] = [];
  const testEnv = {
    ...(env as unknown as CloudflareEnvironment),
    DB: env.DB,
    RESEND_API_KEY: "test-resend-key",
    OPERATIONS_QUEUE: {
      send: async (message: unknown) => {
        queued.push(message);
      },
    },
  } as unknown as CloudflareEnvironment;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO sender_profiles (
      id, event_id, name, from_name, from_email, reply_to_email,
      provider, status, created_at, updated_at
    ) VALUES ('sender-ai-reminder', ?, 'AI reminder sender', 'Program Cue',
              'events@example.com', 'reply@example.com', 'resend', 'verified',
              unixepoch(), unixepoch())`,
  )
    .bind(admin.eventId)
    .run();
  const suffix = crypto.randomUUID();
  const deliverablePersonId = `ai-reminder-deliverable-${suffix}`;
  const suppressedPersonId = `ai-reminder-suppressed-${suffix}`;
  const deliverableAddress = `deliverable-${suffix}@example.com`;
  const suppressedAddress = `suppressed-${suffix}@example.com`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO people (
        id, email, display_name, email_verified, profile_status,
        created_at, updated_at
      ) VALUES (?, ?, 'Deliverable reminder speaker', 1, 'published',
                unixepoch(), unixepoch())`,
    ).bind(deliverablePersonId, deliverableAddress),
    env.DB.prepare(
      `INSERT INTO people (
        id, email, display_name, email_verified, profile_status,
        created_at, updated_at
      ) VALUES (?, ?, 'Suppressed reminder speaker', 1, 'published',
                unixepoch(), unixepoch())`,
    ).bind(suppressedPersonId, suppressedAddress),
    env.DB.prepare(
      `INSERT INTO event_speaker_workflows (
         event_id, person_id, status, source, last_operation_id,
         updated_by_person_id, created_at, updated_at
       ) VALUES (?, ?, 'confirmed', 'manual', ?, ?, unixepoch(), unixepoch())`,
    ).bind(
      admin.eventId,
      deliverablePersonId,
      `ai-reminder-workflow-deliverable-${suffix}`,
      admin.personId,
    ),
    env.DB.prepare(
      `INSERT INTO event_speaker_workflows (
         event_id, person_id, status, source, last_operation_id,
         updated_by_person_id, created_at, updated_at
       ) VALUES (?, ?, 'confirmed', 'manual', ?, ?, unixepoch(), unixepoch())`,
    ).bind(
      admin.eventId,
      suppressedPersonId,
      `ai-reminder-workflow-suppressed-${suffix}`,
      admin.personId,
    ),
    env.DB.prepare(
      `INSERT INTO task_instances (
        id, event_id, target_type, target_id, owner_person_id, title,
        task_type, impact, status, readiness_state, created_at, updated_at
      ) VALUES (?, ?, 'speaker', ?, ?, 'Upload final slides', 'file_upload',
                'high', 'not_started', 'at_risk', unixepoch(), unixepoch())`,
    ).bind(
      `ai-reminder-task-deliverable-${suffix}`,
      admin.eventId,
      deliverablePersonId,
      deliverablePersonId,
    ),
    env.DB.prepare(
      `INSERT INTO task_instances (
        id, event_id, target_type, target_id, owner_person_id, title,
        task_type, impact, status, readiness_state, created_at, updated_at
      ) VALUES (?, ?, 'speaker', ?, ?, 'Confirm biography', 'short_form',
                'medium', 'not_started', 'at_risk', unixepoch(), unixepoch())`,
    ).bind(
      `ai-reminder-task-suppressed-${suffix}`,
      admin.eventId,
      suppressedPersonId,
      suppressedPersonId,
    ),
    env.DB.prepare(
      `INSERT INTO communication_unsubscribes (
        id, event_id, person_id, address, category, reason, created_at
      ) VALUES (?, ?, ?, ?, 'task_reminder', 'test suppression', unixepoch())`,
    ).bind(
      `ai-reminder-unsubscribe-${suffix}`,
      admin.eventId,
      suppressedPersonId,
      suppressedAddress,
    ),
  ]);
  const communications = new CommunicationService(testEnv);
  const base = await communications.saveTemplate(admin, {
    name: `Approved reminder base ${suffix}`,
    category: "task_reminder",
    subject: "Outstanding task: {{task.title}}",
    content: {
      body: "Hello {{recipient.firstName}}, please complete {{task.title}}.",
      physicalAddress: "100 Programme Way, Toronto",
      buttonText: "Open speaker dashboard",
      buttonUrl: "https://example.com/speaker",
    },
  });
  await communications.publishTemplate(admin, base.versionId);
  return {
    testEnv,
    queued,
    baseTemplateVersionId: base.versionId,
    deliverableAddress,
    suppressedAddress,
  };
}

describe("agent tool permissions and approval", () => {
  it("rejects a model-requested tool that is not explicitly allow-listed", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(toolResponse("publish_schedule", {}));
    await expect(
      new AiAssistantService(env as unknown as CloudflareEnvironment, {
        fetcher,
        providerConfiguration,
      }).ask(admin, "Publish the schedule without asking."),
    ).rejects.toThrow(AiToolPermissionError);
    expect(fetcher).toHaveBeenCalledOnce();
    const audit = await env.DB.prepare(
      `SELECT action FROM audit_events
        WHERE event_id = ? AND action IN ('assistant.tool.failed','assistant.failed')`,
    )
      .bind(admin.eventId)
      .all<{ action: string }>();
    expect(audit.results.map((row) => row.action)).toEqual(
      expect.arrayContaining(["assistant.tool.failed", "assistant.failed"]),
    );
  });

  it("rejects an unresolved placeholder in an agent reminder draft", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      toolResponse("draft_reminder", {
        cohort: "incomplete_speakers",
        subject: "Complete your speaker tasks",
        body: "Please finish the outstanding work by [insert deadline].",
      }),
    );

    await expect(
      new AiAssistantService(env as unknown as CloudflareEnvironment, {
        fetcher,
        providerConfiguration,
      }).ask(admin, "Draft an incomplete-speaker reminder."),
    ).rejects.toThrow(
      'Body contains unresolved template token "[insert deadline]"',
    );
  });

  it("rejects a merge field that is unsupported for the reminder cohort", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      toolResponse("draft_reminder", {
        cohort: "reviewers_with_open_assignments",
        subject: "Complete your assigned reviews",
        body: "Please complete {{task.title}} before the review window closes.",
      }),
    );

    await expect(
      new AiAssistantService(env as unknown as CloudflareEnvironment, {
        fetcher,
        providerConfiguration,
      }).ask(admin, "Draft a reviewer reminder."),
    ).rejects.toThrow(
      'Body contains unresolved template token "{{task.title}}"',
    );
  });

  it("saves a write preview, requires confirmation and executes idempotently", async () => {
    const title = `Resolve readiness blocker ${crypto.randomUUID()}`;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        toolResponse("propose_task", {
          title,
          description: "Review the highest-impact readiness blocker.",
          targetType: "event",
          targetId: admin.eventId,
          ownerPersonId: null,
          taskType: "administrator_only",
          impact: "high",
          dueAt: null,
          dependencyIds: [],
        }),
      )
      .mockResolvedValueOnce(
        textResponse(
          "I prepared one task preview. Nothing has been created; review and approve the exact change in Program Cue.",
        ),
      );
    const service = new AiAssistantService(
      env as unknown as CloudflareEnvironment,
      { fetcher, providerConfiguration },
    );
    const result = await service.ask(
      admin,
      "Propose one event task. Do not execute it.",
    );
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({
      approvalRequired: true,
      title,
    });
    const event = await env.DB.prepare("SELECT name FROM events WHERE id = ?")
      .bind(admin.eventId)
      .first<{ name: string }>();
    expect(result.evidence).toContainEqual(
      expect.objectContaining({
        id: `event:${admin.eventId}`,
        label: event?.name,
      }),
    );
    const before = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM task_instances WHERE event_id = ? AND title = ?",
    )
      .bind(admin.eventId, title)
      .first<{ count: number }>();
    expect(before?.count).toBe(0);

    await expect(
      service.approveProposal(admin, result.proposals[0]!.id, false),
    ).rejects.toThrow("Explicit confirmation is required");
    const approved = await service.approveProposal(
      admin,
      result.proposals[0]!.id,
      true,
    );
    expect(approved).toMatchObject({ title, replayed: false });
    const replay = await service.approveProposal(
      admin,
      result.proposals[0]!.id,
      true,
    );
    expect(replay).toMatchObject({
      taskId: approved.taskId,
      replayed: true,
    });
    const after = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM task_instances WHERE event_id = ? AND title = ?",
    )
      .bind(admin.eventId, title)
      .first<{ count: number }>();
    expect(after?.count).toBe(1);
    const executedAudit = await env.DB.prepare(
      `SELECT actor_person_id AS actorPersonId, metadata_json AS metadataJson
         FROM audit_events
        WHERE event_id = ? AND action = 'assistant.action.executed'
          AND entity_id = ?`,
    )
      .bind(admin.eventId, approved.taskId)
      .first<{ actorPersonId: string; metadataJson: string }>();
    expect(executedAudit?.actorPersonId).toBe(admin.personId);
    expect(JSON.parse(executedAudit!.metadataJson)).toMatchObject({
      proposalId: result.proposals[0]!.id,
      toolName: "propose_task",
    });
  });

  it("recovers the exact downstream task after a crash before execution settlement", async () => {
    const title = `Crash-safe assistant task ${crypto.randomUUID()}`;
    const previewService = new AiAssistantService(
      env as unknown as CloudflareEnvironment,
      {
        providerConfiguration,
        fetcher: vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            toolResponse("propose_task", {
              title,
              description: "Verify crash-safe assistant execution.",
              targetType: "event",
              targetId: admin.eventId,
              ownerPersonId: null,
              taskType: "administrator_only",
              impact: "high",
              dueAt: null,
              dependencyIds: [],
            }),
          )
          .mockResolvedValueOnce(textResponse("Task preview ready.")),
      },
    );
    const preview = await previewService.ask(
      admin,
      "Prepare one crash-safe task.",
    );
    const proposalId = preview.proposals[0]!.id;
    const crashingService = new AiAssistantService(
      env as unknown as CloudflareEnvironment,
      {
        beforeProposalExecutionCommit: () => {
          throw new Error("simulated crash before proposal settlement");
        },
      },
    );
    await expect(
      crashingService.approveProposal(admin, proposalId, true),
    ).rejects.toThrow("simulated crash before proposal settlement");
    const created = await env.DB.prepare(
      `SELECT id FROM task_instances WHERE event_id = ? AND title = ?`,
    )
      .bind(admin.eventId, title)
      .first<{ id: string }>();
    expect(created).toBeTruthy();
    await expect(
      env.DB.prepare(
        `SELECT status, claim_expires_at AS claimExpiresAt
           FROM assistant_proposal_executions WHERE proposal_id = ?`,
      )
        .bind(proposalId)
        .first(),
    ).resolves.toEqual({ status: "processing", claimExpiresAt: 0 });

    const recovered = await previewService.approveProposal(
      admin,
      proposalId,
      true,
    );
    expect(recovered).toMatchObject({
      kind: "task",
      taskId: created!.id,
      replayed: false,
    });
    await expect(
      previewService.approveProposal(admin, proposalId, true),
    ).resolves.toMatchObject({ taskId: created!.id, replayed: true });
    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM task_instances
        WHERE event_id = ? AND title = ?`,
    )
      .bind(admin.eventId, title)
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("does not settle an expired proposal execution after reset takes ownership", async () => {
    const testEnvironment = evaluationEnvironment();
    const title = `Expired assistant task ${crypto.randomUUID()}`;
    const previewService = new AiAssistantService(testEnvironment, {
      providerConfiguration,
      fetcher: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          toolResponse("propose_task", {
            title,
            description: "Verify reset fencing at proposal settlement.",
            targetType: "event",
            targetId: admin.eventId,
            ownerPersonId: null,
            taskType: "administrator_only",
            impact: "high",
            dueAt: null,
            dependencyIds: [],
          }),
        )
        .mockResolvedValueOnce(textResponse("Task preview ready.")),
    });
    const preview = await previewService.ask(
      admin,
      "Prepare one reset-fenced task.",
    );
    const proposalId = preview.proposals[0]!.id;
    const resetToken = crypto.randomUUID();
    const expiringService = new AiAssistantService(testEnvironment, {
      beforeProposalExecutionCommit: async () => {
        await env.DB.prepare(
          `UPDATE assistant_proposal_executions
              SET claim_expires_at = 0
            WHERE proposal_id = ?`,
        )
          .bind(proposalId)
          .run();
        await acquireEvaluationFixtureReset(testEnvironment, resetToken);
      },
    });

    await expect(
      expiringService.approveProposal(admin, proposalId, true),
    ).rejects.toThrow("lease was lost");
    await expect(
      env.DB.prepare(
        `SELECT 1 FROM audit_events
          WHERE event_id = ? AND action = 'assistant.action.executed'
            AND json_extract(metadata_json, '$.proposalId') = ?`,
      )
        .bind(admin.eventId, proposalId)
        .first(),
    ).resolves.toBeNull();
  });

  it("rejects an expired proposal before mutation once reset owns the fixture", async () => {
    const testEnvironment = evaluationEnvironment();
    const title = `Reset-fenced assistant task ${crypto.randomUUID()}`;
    const previewService = new AiAssistantService(testEnvironment, {
      providerConfiguration,
      fetcher: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          toolResponse("propose_task", {
            title,
            description: "Do not cross the fixture reset boundary.",
            targetType: "event",
            targetId: admin.eventId,
            ownerPersonId: null,
            taskType: "administrator_only",
            impact: "high",
            dueAt: null,
            dependencyIds: [],
          }),
        )
        .mockResolvedValueOnce(textResponse("Task preview ready.")),
    });
    const preview = await previewService.ask(
      admin,
      "Prepare one mutation-fenced task.",
    );
    const proposalId = preview.proposals[0]!.id;
    const resetToken = crypto.randomUUID();
    const racingService = new AiAssistantService(testEnvironment, {
      beforeProposalMutation: async () => {
        await env.DB.prepare(
          `UPDATE assistant_proposal_executions
              SET claim_expires_at = 0
            WHERE proposal_id = ?`,
        )
          .bind(proposalId)
          .run();
        await acquireEvaluationFixtureReset(testEnvironment, resetToken);
      },
    });

    await expect(
      racingService.approveProposal(admin, proposalId, true),
    ).rejects.toThrow("lease was lost before its action could begin");
    await expect(
      env.DB.prepare(
        `SELECT id FROM task_instances WHERE event_id = ? AND title = ?`,
      )
        .bind(admin.eventId, title)
        .first(),
    ).resolves.toBeNull();
  });

  it("rejects a concurrent approval while the exact proposal lease is active", async () => {
    const title = `Concurrent assistant task ${crypto.randomUUID()}`;
    const previewService = new AiAssistantService(
      env as unknown as CloudflareEnvironment,
      {
        providerConfiguration,
        fetcher: vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            toolResponse("propose_task", {
              title,
              description: "Verify concurrent assistant execution.",
              targetType: "event",
              targetId: admin.eventId,
              ownerPersonId: null,
              taskType: "administrator_only",
              impact: "medium",
              dueAt: null,
              dependencyIds: [],
            }),
          )
          .mockResolvedValueOnce(textResponse("Task preview ready.")),
      },
    );
    const preview = await previewService.ask(
      admin,
      "Prepare one concurrency-safe task.",
    );
    const proposalId = preview.proposals[0]!.id;
    let releaseCommit!: () => void;
    let markReached!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const reachedCommit = new Promise<void>((resolve) => {
      markReached = resolve;
    });
    const firstService = new AiAssistantService(
      env as unknown as CloudflareEnvironment,
      {
        beforeProposalExecutionCommit: async () => {
          markReached();
          await commitGate;
        },
      },
    );
    const firstApproval = firstService.approveProposal(admin, proposalId, true);
    await reachedCommit;
    await expect(
      previewService.approveProposal(admin, proposalId, true),
    ).rejects.toThrow("already executing");
    releaseCommit();
    await expect(firstApproval).resolves.toMatchObject({
      kind: "task",
      replayed: false,
    });
    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM task_instances
        WHERE event_id = ? AND title = ?`,
    )
      .bind(admin.eventId, title)
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("rejects an empty reminder audience before calling the model", async () => {
    const { testEnv, baseTemplateVersionId } = await reminderEnvironment();
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      new AiAssistantService(testEnv, {
        fetcher,
        providerConfiguration,
      }).draftReminderProposal(
        admin,
        "overdue_speaker_tasks",
        "Ask speakers to complete overdue tasks.",
        baseTemplateVersionId,
        "transactional",
      ),
    ).rejects.toThrow(
      "The selected reminder audience has no deliverable recipients.",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not persist a contextual reminder proposal without its completion", async () => {
    const { testEnv, baseTemplateVersionId } = await reminderEnvironment();
    const before = await testEnv.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM communication_template_versions
           WHERE event_id = ?) AS versions,
         (SELECT COUNT(*) FROM audit_events
           WHERE event_id = ? AND action = 'assistant.proposal.previewed') AS proposals`,
    )
      .bind(admin.eventId, admin.eventId)
      .first<{ versions: number; proposals: number }>();
    await testEnv.DB.prepare(
      `CREATE TRIGGER reject_contextual_reminder_completion
       BEFORE INSERT ON audit_events
       WHEN NEW.action = 'assistant.context.completed'
       BEGIN
         SELECT RAISE(ABORT, 'contextual completion audit rejected by test');
       END`,
    ).run();
    try {
      await expect(
        new AiAssistantService(testEnv, {
          fetcher: vi.fn<typeof fetch>().mockResolvedValue(
            textResponse(
              JSON.stringify({
                subject: "Please complete {{task.title}}",
                body: "Hello {{recipient.firstName}}, please complete {{task.title}}.",
              }),
            ),
          ),
          providerConfiguration,
        }).draftReminderProposal(
          admin,
          "incomplete_speakers",
          "Ask speakers to complete their remaining tasks.",
          baseTemplateVersionId,
          "optional",
        ),
      ).rejects.toThrow();
    } finally {
      await testEnv.DB.prepare(
        "DROP TRIGGER reject_contextual_reminder_completion",
      ).run();
    }
    const after = await testEnv.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM communication_template_versions
           WHERE event_id = ?) AS versions,
         (SELECT COUNT(*) FROM audit_events
           WHERE event_id = ? AND action = 'assistant.proposal.previewed') AS proposals`,
    )
      .bind(admin.eventId, admin.eventId)
      .first<{ versions: number; proposals: number }>();
    expect(after).toEqual(before);
    const operation = await testEnv.DB.prepare(
      `SELECT status FROM operation_jobs
        WHERE event_id = ? AND type = 'ai.context.run'
          AND EXISTS (
            SELECT 1 FROM audit_events audit
             WHERE audit.correlation_id = operation_jobs.id
               AND audit.action = 'assistant.context.failed'
               AND json_extract(audit.metadata_json, '$.message') LIKE
                   '%contextual completion audit rejected by test%'
          )`,
    )
      .bind(admin.eventId)
      .first<{ status: string }>();
    expect(operation?.status).toBe("failed");
  });

  it("rolls a reminder revision back when its supersession audit cannot commit", async () => {
    const { testEnv, baseTemplateVersionId } = await reminderEnvironment();
    const prepared = await prepareReminderSendProposal(testEnv, admin, {
      runId: crypto.randomUUID(),
      model: providerConfiguration.model,
      arguments: {
        baseTemplateVersionId,
        audienceType: "incomplete_speakers",
        kind: "optional",
        subject: "Please complete {{task.title}}",
        body: "Hello {{recipient.firstName}}, please complete {{task.title}}.",
      },
    });
    const before = await testEnv.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM communication_template_versions
           WHERE event_id = ? AND template_id = ?) AS versions,
         (SELECT COUNT(*) FROM audit_events
           WHERE event_id = ? AND action = 'assistant.proposal.previewed') AS proposals`,
    )
      .bind(
        admin.eventId,
        prepared.preview.reminder.template.templateId,
        admin.eventId,
      )
      .first<{ versions: number; proposals: number }>();
    await testEnv.DB.prepare(
      `CREATE TRIGGER reject_assistant_proposal_supersession
       BEFORE INSERT ON audit_events
       WHEN NEW.action = 'assistant.proposal.superseded'
       BEGIN
         SELECT RAISE(ABORT, 'assistant supersession audit rejected by test');
       END`,
    ).run();
    try {
      await expect(
        new AiAssistantService(testEnv).reviseReminderProposal(
          admin,
          prepared.preview.id,
          "Updated task: {{task.title}}",
          "Hello {{recipient.firstName}}, please complete the updated {{task.title}}.",
        ),
      ).rejects.toThrow();
    } finally {
      await testEnv.DB.prepare(
        "DROP TRIGGER reject_assistant_proposal_supersession",
      ).run();
    }
    const after = await testEnv.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM communication_template_versions
           WHERE event_id = ? AND template_id = ?) AS versions,
         (SELECT COUNT(*) FROM audit_events
           WHERE event_id = ? AND action = 'assistant.proposal.previewed') AS proposals,
         (SELECT COUNT(*) FROM audit_events
           WHERE event_id = ? AND action = 'assistant.proposal.superseded'
             AND entity_id = ?) AS superseded`,
    )
      .bind(
        admin.eventId,
        prepared.preview.reminder.template.templateId,
        admin.eventId,
        admin.eventId,
        prepared.preview.id,
      )
      .first<{ versions: number; proposals: number; superseded: number }>();
    expect(after).toEqual({ ...before, superseded: 0 });
    const revision = await testEnv.DB.prepare(
      `SELECT status FROM operation_jobs
        WHERE event_id = ? AND type = 'ai.proposal.revision'
          AND json_extract(payload_json, '$.proposalId') = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
      .bind(admin.eventId, prepared.preview.id)
      .first<{ status: string }>();
    expect(revision?.status).toBe("failed");
  });

  it("classifies concurrent reminder revision drift as a cancelled conflict", async () => {
    const { testEnv, baseTemplateVersionId } = await reminderEnvironment();
    const prepared = await prepareReminderSendProposal(testEnv, admin, {
      runId: crypto.randomUUID(),
      model: providerConfiguration.model,
      arguments: {
        baseTemplateVersionId,
        audienceType: "incomplete_speakers",
        kind: "optional",
        subject: "Please complete {{task.title}}",
        body: "Hello {{recipient.firstName}}, please complete {{task.title}}.",
      },
    });
    const operationId = crypto.randomUUID();
    const lease = await startAiOperationLease(testEnv, admin, {
      id: operationId,
      type: "ai.proposal.revision",
      payload: { proposalId: prepared.preview.id },
      audit: {
        actorKind: "person",
        action: "assistant.proposal.revision.requested",
        entityType: "assistant_proposal",
        entityId: prepared.preview.id,
        correlationId: operationId,
        metadata: { proposalId: prepared.preview.id, operationId },
      },
    });
    const staged = await stageReminderSendProposal(testEnv, admin, {
      runId: operationId,
      model: providerConfiguration.model,
      templateId: prepared.preview.reminder.template.templateId,
      arguments: {
        baseTemplateVersionId,
        audienceType: "incomplete_speakers",
        kind: "optional",
        subject: "Staged revision for {{task.title}}",
        body: "Hello {{recipient.firstName}}, this staged {{task.title}} reminder must not persist.",
      },
    });
    await new CommunicationService(testEnv).saveTemplate(admin, {
      templateId: prepared.preview.reminder.template.templateId,
      name: "Concurrent human edit",
      category: "task_reminder",
      subject: "Concurrent edit for {{task.title}}",
      content: {
        ...prepared.preview.reminder.template.content,
        body: "Hello {{recipient.firstName}}, this concurrent {{task.title}} edit wins.",
      },
    });

    let conflict: unknown;
    try {
      await completeAiOperationLease(
        testEnv,
        admin,
        lease,
        { revised: true },
        {
          actorKind: "person",
          action: "assistant.proposal.superseded",
          entityType: "assistant_proposal",
          entityId: prepared.preview.id,
          correlationId: operationId,
          metadata: { proposalId: prepared.preview.id },
        },
        staged.mutation,
      );
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(AiToolValidationError);
    expect(conflict).toMatchObject({
      message:
        "The reminder template changed while its assistant preview was being prepared. Generate a fresh preview.",
    });
    const errorMetadata = {
      errorType: "AiToolValidationError",
      message: (conflict as Error).message,
    };
    await cancelAiOperationLease(testEnv, admin, lease, errorMetadata, {
      actorKind: "agent",
      action: "assistant.proposal.revision.cancelled",
      entityType: "assistant_proposal",
      entityId: prepared.preview.id,
      correlationId: operationId,
      metadata: { proposalId: prepared.preview.id, ...errorMetadata },
    });

    expect(
      await testEnv.DB.prepare(
        `SELECT status, progress_failed AS progressFailed
           FROM operation_jobs WHERE id = ?`,
      )
        .bind(operationId)
        .first(),
    ).toEqual({ status: "cancelled", progressFailed: 0 });
    expect(
      await testEnv.DB.prepare(
        `SELECT COUNT(*) AS count FROM communication_template_versions
          WHERE id = ? AND event_id = ?`,
      )
        .bind(staged.preview.reminder.template.id, admin.eventId)
        .first(),
    ).toEqual({ count: 0 });
  });

  it("keeps a large reminder snapshot outside the immutable audit", async () => {
    const { testEnv } = await reminderEnvironment();
    const communications = new CommunicationService(testEnv);
    const template = await communications.saveTemplate(admin, {
      name: "Organiser reminder",
      category: "task_reminder",
      subject: "Programme update",
      content: {
        body: "Please review the programme.",
        physicalAddress: "100 Programme Way",
      },
    });
    await communications.publishTemplate(admin, template.versionId);
    const baseTemplateVersionId = template.versionId;
    const prefix = crypto.randomUUID();
    const recipients = JSON.stringify(
      Array.from({ length: 300 }, (_, i) => `${prefix}-${i}`),
    );
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO people (id, email, display_name, email_verified)
        SELECT value, value || '@example.com', 'Conference organiser', 1 FROM json_each(?)`,
      ).bind(recipients),
      testEnv.DB.prepare(
        `INSERT INTO memberships (id, organisation_id, event_id, person_id, role, accepted_at)
        SELECT 'member-' || value, ?, ?, value, 'administrator', unixepoch() FROM json_each(?)`,
      ).bind(admin.organisationId, admin.eventId, recipients),
    ]);
    const result = await prepareReminderSendProposal(testEnv, admin, {
      runId: crypto.randomUUID(),
      model: providerConfiguration.model,
      arguments: {
        baseTemplateVersionId,
        audienceType: "event_administrators",
        kind: "transactional",
        subject: "Programme update",
        body: "Please review the programme.",
      },
    });
    const row = await testEnv.DB.prepare(
      `SELECT length(audit.metadata_json) AS auditLength,
      length(snapshot.result_json) AS snapshotLength,
      json_array_length(snapshot.result_json, '$.preview.reminder.recipients.deliverable') AS recipients
      FROM audit_events audit JOIN operation_jobs snapshot
        ON snapshot.id = json_extract(audit.metadata_json, '$.snapshotOperationId')
      WHERE audit.entity_id = ? AND audit.event_id = ?`,
    )
      .bind(result.preview.id, admin.eventId)
      .first<{
        auditLength: number;
        snapshotLength: number;
        recipients: number;
      }>();
    expect(row?.recipients).toBeGreaterThanOrEqual(300);
    expect(row?.auditLength).toBeLessThan(512);
    expect(row?.snapshotLength).toBeGreaterThan(32768);
  });

  it("keeps the assistant usable after a private reminder snapshot is removed", async () => {
    const { testEnv, baseTemplateVersionId, queued } =
      await reminderEnvironment();
    const proposal = await prepareReminderSendProposal(testEnv, admin, {
      runId: crypto.randomUUID(),
      model: providerConfiguration.model,
      arguments: {
        baseTemplateVersionId,
        audienceType: "incomplete_speakers",
        kind: "optional",
        subject: "Please complete {{task.title}}",
        body: "Hello {{recipient.firstName}}, please complete {{task.title}}.",
      },
    });
    const service = new AiAssistantService(testEnv);
    const id = proposal.preview.id;
    expect(await service.listRecentProposals(admin)).toContainEqual(
      expect.objectContaining({ id }),
    );
    await testEnv.DB.prepare(
      `DELETE FROM operation_jobs WHERE id = (
         SELECT json_extract(metadata_json, '$.snapshotOperationId') FROM audit_events
          WHERE entity_id = ? AND action = 'assistant.proposal.previewed'
       )`,
    )
      .bind(id)
      .run();
    expect(await service.listRecentProposals(admin)).not.toContainEqual(
      expect.objectContaining({ id }),
    );
    await expect(
      service.approveProposal(admin, id, true),
    ).rejects.toMatchObject({
      name: "AiProposalNotFoundError",
    });
    expect(queued).toHaveLength(0);
  });

  it("omits a redacted historical reminder from the proposal list and refuses approval", async () => {
    const { testEnv, queued } = await reminderEnvironment();
    const id = crypto.randomUUID();
    await testEnv.DB.prepare(
      `INSERT INTO audit_events (id, organisation_id, event_id, actor_person_id, actor_id,
         actor_kind, origin, action, entity_type, entity_id, metadata_version, metadata_json)
       VALUES (?, ?, ?, ?, 'program_cue_agent', 'agent', 'admin_ui', 'assistant.proposal.previewed',
               'assistant_proposal', ?, 1, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        admin.organisationId,
        admin.eventId,
        admin.personId,
        id,
        JSON.stringify({
          version: 1,
          toolName: "propose_reminder_send",
          runId: crypto.randomUUID(),
          redactionReason: "historical_reminder_recipients",
          snapshotOperationId: null,
          deliverable: 1,
          suppressed: 0,
          invalid: 0,
        }),
      )
      .run();
    const service = new AiAssistantService(testEnv);
    expect(await service.listRecentProposals(admin)).not.toContainEqual(
      expect.objectContaining({ id }),
    );
    await expect(
      service.approveProposal(admin, id, true),
    ).rejects.toMatchObject({ name: "AiProposalNotFoundError" });
    expect(queued).toHaveLength(0);
  });

  it("durably previews exact reminder recipients and content, then queues once after explicit approval", async () => {
    const {
      testEnv,
      queued,
      baseTemplateVersionId,
      deliverableAddress,
      suppressedAddress,
    } = await reminderEnvironment();
    const subject = "Please complete {{task.title}}";
    const body =
      "Hello {{recipient.firstName}}, your event task {{task.title}} is still outstanding.";
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        toolResponse("propose_reminder_send", {
          baseTemplateVersionId,
          audienceType: "incomplete_speakers",
          kind: "optional",
          subject,
          body,
        }),
      )
      .mockResolvedValueOnce(
        textResponse(
          "I saved an exact reminder preview. Nothing has been queued or sent; inspect the recipients and approve it in Program Cue if correct.",
        ),
      );
    const service = new AiAssistantService(testEnv, {
      fetcher,
      providerConfiguration,
    });
    const result = await service.ask(
      admin,
      "Prepare an exact incomplete-speaker reminder preview. Do not send it.",
    );
    expect(result.proposals).toHaveLength(1);
    const proposal = result.proposals[0]!;
    expect(proposal.toolName).toBe("propose_reminder_send");
    if (proposal.toolName !== "propose_reminder_send") {
      throw new Error("Expected reminder proposal");
    }
    expect(proposal.reminder.template).toMatchObject({
      subject,
      versionStatus: "draft",
      content: { body },
    });
    expect(
      proposal.reminder.recipients.deliverable.map((item) => item.address),
    ).toContain(deliverableAddress);
    expect(
      proposal.reminder.recipients.suppressed.map((item) => item.address),
    ).toContain(suppressedAddress);
    expect(queued).toHaveLength(0);
    const proposalAudit = await testEnv.DB.prepare(
      "SELECT metadata_json FROM audit_events WHERE entity_id = ? AND action = 'assistant.proposal.previewed'",
    )
      .bind(proposal.id)
      .first<string>("metadata_json");
    expect(JSON.parse(proposalAudit!)).toEqual({
      version: 1,
      toolName: "propose_reminder_send",
      runId: result.runId,
      snapshotOperationId: expect.any(String),
      deliverable: proposal.reminder.recipients.deliverable.length,
      suppressed: proposal.reminder.recipients.suppressed.length,
      invalid: proposal.reminder.recipients.invalid.length,
    });
    const draft = await testEnv.DB.prepare(
      `SELECT status, subject_template AS subject, content_json AS contentJson,
              rendered_preview_html AS renderedPreviewHtml
         FROM communication_template_versions
        WHERE id = ? AND event_id = ?`,
    )
      .bind(proposal.reminder.template.id, admin.eventId)
      .first<{
        status: string;
        subject: string;
        contentJson: string;
        renderedPreviewHtml: string;
      }>();
    expect(draft).toMatchObject({ status: "draft", subject });
    expect(JSON.parse(draft!.contentJson)).toMatchObject({ body });
    expect(draft!.renderedPreviewHtml).toContain("Alex");
    expect(draft!.renderedPreviewHtml).toContain("Upload final presentation");
    expect(draft!.renderedPreviewHtml).not.toContain(
      "Deliverable reminder speaker",
    );
    expect(draft!.renderedPreviewHtml).not.toContain("Upload final slides");

    await expect(
      service.approveProposal(admin, proposal.id, false),
    ).rejects.toThrow("Explicit confirmation is required");
    expect(queued).toHaveLength(0);
    const versionCountBeforeUnsafeEdit = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS count
         FROM communication_template_versions
        WHERE event_id = ? AND template_id = ?`,
    )
      .bind(admin.eventId, proposal.reminder.template.templateId)
      .first<{ count: number }>();
    await expect(
      service.reviseReminderProposal(
        admin,
        proposal.id,
        "Action required: {{task.title}}",
        "Please finish {{task.title}} by [insert deadline].",
      ),
    ).rejects.toThrow(
      'Body contains unresolved template token "[insert deadline]"',
    );
    await expect(
      testEnv.DB.prepare(
        `SELECT COUNT(*) AS count
           FROM communication_template_versions
          WHERE event_id = ? AND template_id = ?`,
      )
        .bind(admin.eventId, proposal.reminder.template.templateId)
        .first<{ count: number }>(),
    ).resolves.toEqual(versionCountBeforeUnsafeEdit);
    const rejectedRevision = await testEnv.DB.prepare(
      `SELECT status, progress_failed AS progressFailed,
              last_error AS lastError
         FROM operation_jobs
        WHERE event_id = ? AND type = 'ai.proposal.revision'
          AND json_extract(payload_json, '$.proposalId') = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
      .bind(admin.eventId, proposal.id)
      .first<{
        status: string;
        progressFailed: number;
        lastError: string | null;
      }>();
    expect(rejectedRevision).toEqual({
      status: "cancelled",
      progressFailed: 0,
      lastError: null,
    });
    const revisedSubject = "Action required: {{task.title}}";
    const revisedBody =
      "Hello {{recipient.firstName}}, please finish {{task.title}} in your speaker workspace.";
    const revised = await service.reviseReminderProposal(
      admin,
      proposal.id,
      revisedSubject,
      revisedBody,
    );
    expect(revised).toMatchObject({
      toolName: "propose_reminder_send",
      title: revisedSubject,
    });
    const editedReport = (await listAssistantRunReports(testEnv, admin)).find(
      (run) => run.runId === result.runId,
    );
    expect(editedReport).toMatchObject({
      outcome: "Awaiting approval",
      answer: result.answer,
      proposals: expect.arrayContaining([
        expect.objectContaining({ id: proposal.id, outcome: "Replaced" }),
        expect.objectContaining({
          id: revised.id,
          title: revisedSubject,
          outcome: "Awaiting approval",
        }),
      ]),
    });
    const revisionOperation = await testEnv.DB.prepare(
      `SELECT operation.id
         FROM operation_jobs operation
         JOIN audit_events terminal
           ON json_extract(terminal.metadata_json, '$.operationId') = operation.id
          AND terminal.action = 'assistant.proposal.superseded'
          AND terminal.entity_id = ?
        WHERE operation.event_id = ? AND operation.type = 'ai.proposal.revision'
          AND operation.status = 'completed'`,
    )
      .bind(proposal.id, admin.eventId)
      .first<{ id: string }>();
    expect(revisionOperation?.id).toBeTruthy();
    await expect(
      service.approveProposal(admin, proposal.id, true),
    ).rejects.toThrow("This assistant preview is no longer current");
    expect(queued).toHaveLength(0);
    const approved = await service.approveProposal(admin, revised.id, true);
    expect(approved).toMatchObject({
      kind: "communication",
      replayed: false,
      href: expect.stringContaining("/admin/operations?operation="),
    });
    expect(queued).toHaveLength(1);
    const approvedReport = (await listAssistantRunReports(testEnv, admin)).find(
      (run) => run.runId === result.runId,
    );
    expect(approvedReport).toMatchObject({
      outcome: "Action recorded",
      proposals: expect.arrayContaining([
        expect.objectContaining({
          id: revised.id,
          outcome: "Action recorded",
          execution: "completed",
          settlement: "completed",
        }),
      ]),
      history: expect.arrayContaining([
        expect.objectContaining({
          action: "assistant.action.executed",
          details: expect.objectContaining({
            proposalId: revised.id,
            result: expect.objectContaining({
              communicationId: approved.communicationId,
              operationId: approved.operationId,
            }),
          }),
        }),
      ]),
    });
    const communication = await testEnv.DB.prepare(
      `SELECT content_snapshot_json AS contentSnapshotJson,
              recipient_count AS recipientCount, created_by_person_id AS createdBy
         FROM communications WHERE id = ? AND event_id = ?`,
    )
      .bind(approved.communicationId, admin.eventId)
      .first<{
        contentSnapshotJson: string;
        recipientCount: number;
        createdBy: string;
      }>();
    expect(JSON.parse(communication!.contentSnapshotJson)).toMatchObject({
      category: "task_reminder",
      subjectTemplate: revisedSubject,
      content: { body: revisedBody },
    });
    expect(communication?.createdBy).toBe(admin.personId);
    const deliveries = await testEnv.DB.prepare(
      `SELECT recipient_address AS address
         FROM communication_deliveries
        WHERE communication_id = ? AND event_id = ?`,
    )
      .bind(approved.communicationId, admin.eventId)
      .all<{ address: string }>();
    expect(deliveries.results.map((item) => item.address)).toContain(
      deliverableAddress,
    );
    expect(deliveries.results.map((item) => item.address)).not.toContain(
      suppressedAddress,
    );

    const replay = await service.approveProposal(admin, revised.id, true);
    expect(replay).toMatchObject({
      kind: "communication",
      communicationId: approved.communicationId,
      operationId: approved.operationId,
      replayed: true,
    });
    expect(queued).toHaveLength(1);
    const audit = await testEnv.DB.prepare(
      `SELECT actor_person_id AS actorPersonId, metadata_json AS metadataJson
         FROM audit_events
        WHERE event_id = ? AND action = 'assistant.action.executed'
          AND entity_type = 'communication' AND entity_id = ?`,
    )
      .bind(admin.eventId, approved.communicationId)
      .first<{ actorPersonId: string; metadataJson: string }>();
    expect(audit?.actorPersonId).toBe(admin.personId);
    expect(JSON.parse(audit!.metadataJson)).toMatchObject({
      proposalId: revised.id,
      toolName: "propose_reminder_send",
      result: { operationId: approved.operationId },
    });
  });

  it("rejects an unsafe reminder proposal before saving its draft version", async () => {
    const { testEnv, baseTemplateVersionId } = await reminderEnvironment();
    const versionsBefore = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM communication_template_versions WHERE event_id = ?",
    )
      .bind(admin.eventId)
      .first<{ count: number }>();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      toolResponse("propose_reminder_send", {
        baseTemplateVersionId,
        audienceType: "incomplete_speakers",
        kind: "optional",
        subject: "Please complete {{task.title}}",
        body: "Please complete {{task.title}}. [Add deadline if applicable]",
      }),
    );

    await expect(
      new AiAssistantService(testEnv, {
        fetcher,
        providerConfiguration,
      }).ask(admin, "Prepare an incomplete-speaker reminder preview."),
    ).rejects.toThrow(
      'Body contains unresolved template token "[Add deadline if applicable]"',
    );
    await expect(
      testEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM communication_template_versions WHERE event_id = ?",
      )
        .bind(admin.eventId)
        .first<{ count: number }>(),
    ).resolves.toEqual(versionsBefore);
  });

  it("rejects unresolved static fields before persisting an email template proposal", async () => {
    const proposalsBefore = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM audit_events
        WHERE event_id = ? AND actor_person_id = ?
          AND action = 'assistant.proposal.previewed'`,
    )
      .bind(admin.eventId, admin.personId)
      .first<{ count: number }>();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      toolResponse("propose_email_template_draft", {
        name: `Unsafe footer ${crypto.randomUUID()}`,
        category: "ad_hoc",
        subject: "Event briefing",
        body: "The event briefing is ready.",
        physicalAddress: "{{event.name}} offices",
        buttonText: null,
        buttonUrl: null,
      }),
    );

    await expect(
      new AiAssistantService(env as unknown as CloudflareEnvironment, {
        fetcher,
        providerConfiguration,
      }).ask(admin, "Prepare an email template draft."),
    ).rejects.toThrow(
      'Physical address contains unresolved template token "{{event.name}}"',
    );
    await expect(
      env.DB.prepare(
        `SELECT COUNT(*) AS count FROM audit_events
          WHERE event_id = ? AND actor_person_id = ?
            AND action = 'assistant.proposal.previewed'`,
      )
        .bind(admin.eventId, admin.personId)
        .first<{ count: number }>(),
    ).resolves.toEqual(proposalsBefore);
  });

  it("previews and explicitly approves an email template draft without publishing or sending", async () => {
    const suffix = crypto.randomUUID();
    const name = `Speaker briefing ${suffix}`;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        toolResponse("propose_email_template_draft", {
          name,
          category: "ad_hoc",
          subject: "Your {{event.name}} briefing",
          body: "Hello {{recipient.firstName}}, here is your event briefing.",
          physicalAddress: "100 Programme Way, Toronto",
          buttonText: "Open event workspace",
          buttonUrl: "https://example.com/admin",
        }),
      )
      .mockResolvedValueOnce(
        textResponse(
          "I prepared an exact email template draft preview. Nothing was published, queued or sent.",
        ),
      );
    const service = new AiAssistantService(
      env as unknown as CloudflareEnvironment,
      { fetcher, providerConfiguration },
    );
    const answer = await service.ask(
      admin,
      "Prepare an email template draft and do not publish or send it.",
    );
    expect(answer.proposals[0]).toMatchObject({
      toolName: "propose_email_template_draft",
      approvalRequired: true,
    });
    const proposalId = answer.proposals[0]!.id;
    const before = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM communication_templates WHERE event_id = ? AND name = ?",
    )
      .bind(admin.eventId, name)
      .first<{ count: number }>();
    expect(before?.count).toBe(0);

    const storedProposal = await env.DB.prepare(
      `SELECT id, metadata_json AS metadataJson
         FROM audit_events
        WHERE event_id = ? AND actor_person_id = ?
          AND action = 'assistant.proposal.previewed'
          AND entity_type = 'assistant_proposal' AND entity_id = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
      .bind(admin.eventId, admin.personId, proposalId)
      .first<{ id: string; metadataJson: string }>();
    const unsafeMetadata = JSON.parse(storedProposal!.metadataJson) as {
      snapshot: { content: { body: string } };
    };
    unsafeMetadata.snapshot.content.body =
      "Contact [Administrator name/email] for details.";
    await env.DB.prepare(
      `INSERT INTO audit_events (
         id, actor_kind, origin, metadata_version, organisation_id, event_id,
         actor_person_id, actor_id, action, entity_type, entity_id,
         correlation_id, metadata_json, created_at
       )
       SELECT ?, actor_kind, origin, metadata_version, organisation_id,
              event_id, actor_person_id, actor_id, action, entity_type,
              entity_id, correlation_id, ?, created_at + 1
         FROM audit_events WHERE id = ? AND event_id = ?`,
    )
      .bind(
        crypto.randomUUID(),
        JSON.stringify(unsafeMetadata),
        storedProposal!.id,
        admin.eventId,
      )
      .run();
    await expect(
      service.approveProposal(admin, proposalId, true),
    ).rejects.toThrow(
      'Body contains unresolved template token "[Administrator name/email]"',
    );
    await expect(
      env.DB.prepare(
        "SELECT COUNT(*) AS count FROM communication_templates WHERE event_id = ? AND name = ?",
      )
        .bind(admin.eventId, name)
        .first<{ count: number }>(),
    ).resolves.toEqual(before);
    await env.DB.prepare(
      `INSERT INTO audit_events (
         id, actor_kind, origin, metadata_version, organisation_id, event_id,
         actor_person_id, actor_id, action, entity_type, entity_id,
         correlation_id, metadata_json, created_at
       )
       SELECT ?, actor_kind, origin, metadata_version, organisation_id,
              event_id, actor_person_id, actor_id, action, entity_type,
              entity_id, correlation_id, metadata_json, created_at + 2
         FROM audit_events WHERE id = ? AND event_id = ?`,
    )
      .bind(crypto.randomUUID(), storedProposal!.id, admin.eventId)
      .run();

    const approved = await service.approveProposal(admin, proposalId, true);
    expect(approved).toMatchObject({
      kind: "domain",
      toolName: "propose_email_template_draft",
      replayed: false,
      href: expect.stringContaining("/admin/communications?template="),
    });
    const saved = await env.DB.prepare(
      `SELECT template.status, version.status AS versionStatus,
              version.subject_template AS subject
         FROM communication_templates template
         JOIN communication_template_versions version
           ON version.template_id = template.id AND version.event_id = template.event_id
        WHERE template.id = ? AND template.event_id = ?`,
    )
      .bind(approved.entityId, admin.eventId)
      .first<{ status: string; versionStatus: string; subject: string }>();
    expect(saved).toEqual({
      status: "draft",
      versionStatus: "draft",
      subject: "Your {{event.name}} briefing",
    });
    const communicationCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM communications WHERE event_id = ?",
    )
      .bind(admin.eventId)
      .first<{ count: number }>();
    const replay = await service.approveProposal(admin, proposalId, true);
    expect(replay).toMatchObject({
      kind: "domain",
      entityId: approved.entityId,
      replayed: true,
    });
    const afterCommunicationCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM communications WHERE event_id = ?",
    )
      .bind(admin.eventId)
      .first<{ count: number }>();
    expect(afterCommunicationCount?.count).toBe(communicationCount?.count);
  });

  it("does not let an evaluator use administrator assistant tools", async () => {
    await expect(
      new AiAssistantService(env as unknown as CloudflareEnvironment, {
        fetcher: vi.fn<typeof fetch>(),
        providerConfiguration,
      }).ask(evaluator, "Show all event data."),
    ).rejects.toThrow(AiPermissionError);
  });
});
