import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Viewer } from "~/platform/auth/authorize.server";
import { ensureDemoData } from "~/platform/demo/seed.server";
import {
  AiProviderSettingsConflictError,
  AiProviderSettingsService,
  AnthropicMessagesProvider,
  WORKERS_AI_MODEL,
  WorkersAiProvider,
} from "./ai-provider.server";
import {
  AI_PROVIDER_RESPONSE_MAX_BYTES,
  AiProviderError,
} from "./openai-responses-provider.server";

const admin: Viewer = {
  personId: "person-demo-admin",
  name: "Olivia Bennett",
  email: "olivia@example.com",
  role: "administrator",
  organisationId: "org-future-events",
  eventId: "evt-foe-2025",
  demo: true,
};

const owner: Viewer = {
  ...admin,
  personId: "person-demo-owner",
  name: "Morgan Chen",
  email: "owner@example.com",
  role: "owner",
};

const providerConfiguration = {
  apiKey: "test-openai-key-with-more-than-twenty-characters",
  model: "gpt-5.6-terra",
};

function providerJson(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json",
      "x-request-id": "openai-request-test",
    },
  });
}

beforeEach(async () => {
  await ensureDemoData(env as unknown as CloudflareEnvironment);
  await env.DB.prepare(
    `UPDATE organisation_ai_settings
        SET provider = 'openai', model = ?, revision = 1,
            last_updated_by_person_id = ?, updated_at = unixepoch()
      WHERE organisation_id = ?`,
  )
    .bind(providerConfiguration.model, admin.personId, admin.organisationId)
    .run();
});

describe("organisation AI provider boundary", () => {
  it("persists an explicit provider/model with CAS and fails fast for its selected credential", async () => {
    const settings = new AiProviderSettingsService(
      env as unknown as CloudflareEnvironment,
    );
    await expect(settings.readiness(admin)).resolves.toMatchObject({
      configured: false,
      missing: ["OPENAI_API_KEY"],
      selection: { provider: "openai", model: providerConfiguration.model },
    });
    const selected = await settings.save(owner, {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      revision: 1,
    });
    expect(selected).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      revision: 2,
    });
    await expect(settings.readiness(admin)).resolves.toMatchObject({
      configured: false,
      missing: ["ANTHROPIC_API_KEY"],
    });
    await expect(
      settings.save(owner, {
        provider: "workers_ai",
        model: "@cf/deepseek-ai/deepseek-v4-flash-0731",
        revision: 1,
      }),
    ).rejects.toBeInstanceOf(AiProviderSettingsConflictError);
  });

  it("accepts only DeepSeek V4 Flash for Workers AI", async () => {
    const settings = new AiProviderSettingsService(
      env as unknown as CloudflareEnvironment,
    );
    await expect(
      settings.save(owner, {
        provider: "workers_ai",
        model: WORKERS_AI_MODEL,
        revision: 1,
      }),
    ).resolves.toEqual({
      provider: "workers_ai",
      model: WORKERS_AI_MODEL,
      revision: 2,
    });
    await expect(
      settings.save(owner, {
        provider: "workers_ai",
        model: "@cf/openai/gpt-oss-120b",
        revision: 2,
      }),
    ).rejects.toThrow(`Workers AI requires the model ${WORKERS_AI_MODEL}.`);
    await expect(settings.getSelection(owner.organisationId)).resolves.toEqual({
      provider: "workers_ai",
      model: WORKERS_AI_MODEL,
      revision: 2,
    });
  });

  it("refuses an external provider for an evaluation session", async () => {
    const settings = new AiProviderSettingsService(
      env as unknown as CloudflareEnvironment,
    );
    const before = await settings.getSelection(owner.organisationId);
    const refusal = await settings
      .save(
        { ...owner, evaluation: true },
        { provider: "openai", model: "gpt-5", revision: before?.revision ?? 0 },
      )
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(403);
    await expect(settings.getSelection(owner.organisationId)).resolves.toEqual(
      before,
    );
  });

  it("rolls back the provider CAS when its audit cannot commit", async () => {
    const settings = new AiProviderSettingsService(
      env as unknown as CloudflareEnvironment,
    );
    await env.DB.prepare(
      `CREATE TRIGGER reject_provider_settings_audit
       BEFORE INSERT ON audit_events
       WHEN NEW.action = 'assistant.provider.updated'
       BEGIN
         SELECT RAISE(ABORT, 'provider settings audit rejected by test');
       END`,
    ).run();
    try {
      await expect(
        settings.save(owner, {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          revision: 1,
        }),
      ).rejects.toThrow("provider settings audit rejected by test");
      await expect(
        settings.getSelection(owner.organisationId),
      ).resolves.toEqual({
        provider: "openai",
        model: providerConfiguration.model,
        revision: 1,
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER reject_provider_settings_audit").run();
    }
  });

  it("maps DeepSeek Chat Completions calls without provider fallback", async () => {
    const run = vi.fn().mockResolvedValue({
      id: "workers-ai-chat-1",
      model: WORKERS_AI_MODEL,
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: '{"summary":"Workers result"}',
          },
        },
      ],
    });
    const provider = new WorkersAiProvider(
      { aiGatewayLogId: "workers-ai-log-1", run },
      WORKERS_AI_MODEL,
    );
    const result = await provider.create({
      instructions: "Use the tool only when needed.",
      input: [{ role: "user", content: "Inspect readiness" }],
      safetyIdentifier: "pc_test",
      textFormat: {
        name: "program_cue_readiness_advisory",
        description: "A structured readiness advisory.",
        schema: {
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary"],
          additionalProperties: false,
        },
      },
      tools: [
        {
          type: "function",
          name: "get_event_readiness",
          description: "Read readiness",
          strict: true,
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      ],
    });
    expect(result).toMatchObject({
      id: "workers-ai-chat-1",
      model: WORKERS_AI_MODEL,
      output_text: '{"summary":"Workers result"}',
    });
    expect(run).toHaveBeenCalledWith(WORKERS_AI_MODEL, {
      messages: [
        { role: "system", content: "Use the tool only when needed." },
        { role: "user", content: "Inspect readiness" },
      ],
      user: "pc_test",
      n: 1,
      reasoning_effort: null,
      max_completion_tokens: 1_600,
      parallel_tool_calls: false,
      tool_choice: "auto",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "program_cue_readiness_advisory",
          description: "A structured readiness advisory.",
          schema: {
            type: "object",
            properties: { summary: { type: "string" } },
            required: ["summary"],
            additionalProperties: false,
          },
          strict: true,
        },
      },
      tools: [
        {
          type: "function",
          function: {
            name: "get_event_readiness",
            description: "Read readiness",
            parameters: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
            strict: true,
          },
        },
      ],
    });
  });

  it("rejects obsolete Workers AI models before calling the binding", () => {
    const run = vi.fn();
    expect(
      () =>
        new WorkersAiProvider(
          { aiGatewayLogId: null, run },
          "@cf/openai/gpt-oss-120b",
        ),
    ).toThrow(`Workers AI requires the model ${WORKERS_AI_MODEL}.`);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a Workers AI result attributed to another model", async () => {
    const run = vi.fn().mockResolvedValue({
      id: "workers-wrong-model",
      model: "@cf/another/model",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "Unexpected model result" },
        },
      ],
    });
    const provider = new WorkersAiProvider(
      { aiGatewayLogId: "workers-wrong-model-log", run },
      WORKERS_AI_MODEL,
    );

    await expect(
      provider.create({
        instructions: "Answer concisely.",
        input: "Inspect readiness",
        safetyIdentifier: "pc_test",
      }),
    ).rejects.toMatchObject({
      name: "AiProviderError",
      providerRequestId: "workers-wrong-model",
      message: `Workers AI returned model @cf/another/model after ${WORKERS_AI_MODEL} was requested; no result was accepted.`,
    });
  });

  it("maps batched DeepSeek tool calls and their results through the shared transcript", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({
        id: "workers-tool-1",
        model: WORKERS_AI_MODEL,
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call-readiness-1",
                  type: "function",
                  function: {
                    name: "get_event_readiness",
                    arguments: "{}",
                  },
                },
                {
                  id: "call-speakers-2",
                  type: "function",
                  function: {
                    name: "find_incomplete_speakers",
                    arguments: '{"limit":10}',
                  },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "workers-text-2",
        model: WORKERS_AI_MODEL,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Readiness is at risk." },
          },
        ],
      });
    const provider = new WorkersAiProvider(
      { aiGatewayLogId: "workers-tool-log", run },
      WORKERS_AI_MODEL,
    );
    const request = {
      instructions: "Use Program Cue evidence.",
      input: [{ role: "user", content: "Inspect readiness" }] as unknown[],
      safetyIdentifier: "pc_test",
      tools: [
        {
          type: "function" as const,
          name: "get_event_readiness",
          description: "Read readiness",
          strict: true as const,
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        {
          type: "function" as const,
          name: "find_incomplete_speakers",
          description: "Read incomplete speakers",
          strict: true as const,
          parameters: {
            type: "object",
            properties: { limit: { type: "number" } },
            required: ["limit"],
            additionalProperties: false,
          },
        },
      ],
    };

    const toolResponse = await provider.create(request);
    expect(toolResponse.output).toContainEqual({
      type: "function_call",
      call_id: "call-readiness-1",
      name: "get_event_readiness",
      arguments: "{}",
    });
    expect(toolResponse.output).toContainEqual({
      type: "function_call",
      call_id: "call-speakers-2",
      name: "find_incomplete_speakers",
      arguments: '{"limit":10}',
    });
    const final = await provider.create({
      ...request,
      input: [
        ...request.input,
        ...toolResponse.output,
        {
          type: "function_call_output",
          call_id: "call-readiness-1",
          output: '{"percentage":73,"status":"at_risk"}',
        },
        {
          type: "function_call_output",
          call_id: "call-speakers-2",
          output: '{"count":2}',
        },
      ],
    });
    expect(final.output_text).toBe("Readiness is at risk.");
    expect(run).toHaveBeenNthCalledWith(
      2,
      WORKERS_AI_MODEL,
      expect.objectContaining({
        messages: [
          { role: "system", content: "Use Program Cue evidence." },
          { role: "user", content: "Inspect readiness" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-readiness-1",
                type: "function",
                function: {
                  name: "get_event_readiness",
                  arguments: "{}",
                },
              },
              {
                id: "call-speakers-2",
                type: "function",
                function: {
                  name: "find_incomplete_speakers",
                  arguments: '{"limit":10}',
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call-readiness-1",
            content: '{"percentage":73,"status":"at_risk"}',
          },
          {
            role: "tool",
            tool_call_id: "call-speakers-2",
            content: '{"count":2}',
          },
        ],
      }),
    );
  });

  it("returns a buffered DeepSeek result to streaming callers without requesting a binding stream", async () => {
    const raw = {
      id: "workers-buffered-1",
      model: WORKERS_AI_MODEL,
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "Workers result" },
        },
      ],
    };
    const deltas: string[] = [];
    const run = vi.fn().mockResolvedValue(raw);
    const provider = new WorkersAiProvider(
      {
        aiGatewayLogId: "workers-log-buffered",
        run,
      },
      WORKERS_AI_MODEL,
    );
    const result = await provider.create({
      instructions: "Answer concisely.",
      input: "Stream a result.",
      safetyIdentifier: "pc_test",
      onTextDelta: (delta) => deltas.push(delta),
    });
    expect(deltas).toEqual(["Workers result"]);
    expect(result.id).toBe("workers-buffered-1");
    expect(run).toHaveBeenCalledWith(
      WORKERS_AI_MODEL,
      expect.not.objectContaining({ stream: true }),
    );
  });

  it("fails fast when DeepSeek exhausts the response budget", async () => {
    const run = vi.fn().mockResolvedValue({
      id: "workers-incomplete-1",
      model: WORKERS_AI_MODEL,
      choices: [
        {
          index: 0,
          finish_reason: "length",
          message: { role: "assistant", content: '{"score":4' },
        },
      ],
    });
    const provider = new WorkersAiProvider(
      { aiGatewayLogId: "workers-log-incomplete", run },
      WORKERS_AI_MODEL,
    );

    await expect(
      provider.create({
        instructions: "Return a structured result.",
        input: "Assess this proposal.",
        safetyIdentifier: "pc_test",
      }),
    ).rejects.toMatchObject({
      name: "AiProviderError",
      providerRequestId: "workers-incomplete-1",
      message:
        "Workers AI exhausted the DeepSeek completion-token budget; no result was accepted.",
    });
  });

  it("rejects DeepSeek tool calls with an inconsistent stop reason", async () => {
    const provider = new WorkersAiProvider(
      {
        aiGatewayLogId: "workers-log-inconsistent",
        run: vi.fn().mockResolvedValue({
          id: "workers-inconsistent-1",
          model: WORKERS_AI_MODEL,
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call-inconsistent-1",
                    type: "function",
                    function: {
                      name: "get_event_readiness",
                      arguments: "{}",
                    },
                  },
                ],
              },
            },
          ],
        }),
      },
      WORKERS_AI_MODEL,
    );

    await expect(
      provider.create({
        instructions: "Use Program Cue evidence.",
        input: "Inspect readiness.",
        safetyIdentifier: "pc_test",
      }),
    ).rejects.toMatchObject({
      name: "AiProviderError",
      providerRequestId: "workers-inconsistent-1",
      message:
        "Workers AI returned tool calls with an inconsistent stop reason; no result was accepted.",
    });
  });

  it("maps strict Anthropic tool calls and results through the shared contract", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        providerJson({
          id: "msg-tool",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "toolu-1",
              name: "get_event_readiness",
              input: {},
            },
          ],
          stop_reason: "tool_use",
        }),
      )
      .mockResolvedValueOnce(
        providerJson({
          id: "msg-text",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Readiness is blocked." }],
          stop_reason: "end_turn",
        }),
      );
    const provider = new AnthropicMessagesProvider(
      { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
      "claude-sonnet-4-6",
      fetcher,
    );
    const request = {
      instructions: "Use Program Cue evidence.",
      input: [{ role: "user", content: "Inspect readiness" }] as unknown[],
      safetyIdentifier: "pc_test",
      tools: [
        {
          type: "function" as const,
          name: "get_event_readiness",
          description: "Read readiness",
          strict: true as const,
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      ],
    };
    const toolCall = await provider.create(request);
    const final = await provider.create({
      ...request,
      input: [
        ...request.input,
        ...toolCall.output,
        {
          type: "function_call_output",
          call_id: "toolu-1",
          output: '{"readiness":72}',
        },
      ],
    });
    expect(final.output_text).toBe("Readiness is blocked.");
    const firstBody = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    expect(firstBody).toMatchObject({
      model: "claude-sonnet-4-6",
      metadata: { user_id: "pc_test" },
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      tools: [{ name: "get_event_readiness", strict: true }],
    });
    expect(fetcher.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
    const secondBody = JSON.parse(String(fetcher.mock.calls[1]![1]?.body));
    expect(secondBody.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: [
            expect.objectContaining({ type: "tool_use", id: "toolu-1" }),
          ],
        }),
        expect.objectContaining({
          role: "user",
          content: [
            expect.objectContaining({
              type: "tool_result",
              tool_use_id: "toolu-1",
            }),
          ],
        }),
      ]),
    );
  });

  it("streams Anthropic text deltas and requires a complete attributed message", async () => {
    const body = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-stream","model":"claude-sonnet-4-6"}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic "}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"stream"}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
      "",
    ].join("\n\n");
    const providerResponse = new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "request-id": "anthropic-request-stream",
      },
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(providerResponse);
    const deltas: string[] = [];
    const result = await new AnthropicMessagesProvider(
      { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
      "claude-sonnet-4-6",
      fetcher,
    ).create({
      instructions: "Answer concisely.",
      input: "Stream a result.",
      safetyIdentifier: "pc_test",
      onTextDelta: (delta) => deltas.push(delta),
    });
    expect(deltas).toEqual(["Anthropic ", "stream"]);
    expect(result).toMatchObject({
      id: "msg-stream",
      model: "claude-sonnet-4-6",
      output_text: "Anthropic stream",
    });
    expect(providerResponse.body?.locked).toBe(false);
  });

  it.each([
    ["max_tokens", "Partial answer that was cut"],
    ["refusal", "I can't help with"],
  ])(
    "rejects an Anthropic message that stopped for %s instead of accepting partial text",
    async (stopReason, partialText) => {
      const provider = new AnthropicMessagesProvider(
        { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
        "claude-sonnet-4-6",
        vi.fn<typeof fetch>().mockResolvedValue(
          providerJson({
            id: `msg-${stopReason}`,
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: partialText }],
            stop_reason: stopReason,
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 4_000,
            },
          }),
        ),
      );
      const failure = await provider
        .create({
          instructions: "Answer concisely.",
          input: "Explain readiness.",
          safetyIdentifier: "pc_test",
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AiProviderError);
      expect(failure).toMatchObject({
        message: `Anthropic response ended with ${stopReason}; no result was accepted.`,
        response: {
          id: `msg-${stopReason}`,
          status: "incomplete",
          incomplete_details: { reason: stopReason },
          output: [],
          usage: { output_tokens: 4_000 },
        },
      });
      expect(
        (failure as AiProviderError).response?.output_text,
      ).toBeUndefined();
    },
  );

  it.each(["max_tokens", "refusal"])(
    "rejects a streamed Anthropic message whose final stop reason is %s",
    async (stopReason) => {
      const body = [
        'data: {"type":"message_start","message":{"id":"msg-stream-stop","model":"claude-sonnet-4-6"}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Partial"}}',
        'data: {"type":"content_block_stop","index":0}',
        `data: {"type":"message_delta","delta":{"stop_reason":"${stopReason}"},"usage":{"output_tokens":7}}`,
        'data: {"type":"message_stop"}',
        "",
      ].join("\n\n");
      const failure = await new AnthropicMessagesProvider(
        { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
        "claude-sonnet-4-6",
        vi.fn<typeof fetch>().mockResolvedValue(
          new Response(body, {
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      )
        .create({
          instructions: "Answer concisely.",
          input: "Stream a result.",
          safetyIdentifier: "pc_test",
          onTextDelta: () => {},
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AiProviderError);
      expect(failure).toMatchObject({
        message: `Anthropic response ended with ${stopReason}; no result was accepted.`,
        response: {
          id: "msg-stream-stop",
          status: "incomplete",
          incomplete_details: { reason: stopReason },
          usage: { output_tokens: 7 },
        },
      });
      expect(
        (failure as AiProviderError).response?.usage_is_partial,
      ).toBeUndefined();
    },
  );

  it("rejects an Anthropic stream that ends without a stop reason", async () => {
    const body = [
      'data: {"type":"message_start","message":{"id":"msg-no-stop","model":"claude-sonnet-4-6"}}',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Text"}}',
      'data: {"type":"message_stop"}',
      "",
    ].join("\n\n");
    await expect(
      new AnthropicMessagesProvider(
        { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
        "claude-sonnet-4-6",
        vi.fn<typeof fetch>().mockResolvedValue(
          new Response(body, {
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      ).create({
        instructions: "Answer concisely.",
        input: "Stream a result.",
        safetyIdentifier: "pc_test",
        onTextDelta: () => {},
      }),
    ).rejects.toThrow(
      "Anthropic response ended with no stop reason; no result was accepted.",
    );
  });

  it("cancels and unlocks a rejected Anthropic stream", async () => {
    let cancellationReason: unknown = null;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: not-json\n\n"));
      },
      cancel(reason) {
        cancellationReason = reason;
      },
    });
    const provider = new AnthropicMessagesProvider(
      { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
      "claude-sonnet-4-6",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(body, {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    await expect(
      provider.create({
        instructions: "Answer concisely.",
        input: "Stream a result.",
        safetyIdentifier: "pc_stream_rejection_test",
        onTextDelta: () => {},
      }),
    ).rejects.toThrow("Anthropic returned invalid streaming JSON.");
    expect(cancellationReason).toBe("AI provider stream rejected");
    expect(body.locked).toBe(false);
  });

  it("rejects an oversized Anthropic stream before consuming it", async () => {
    let cancellationReason: unknown = null;
    const body = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancellationReason = reason;
      },
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, {
        headers: {
          "content-length": String(AI_PROVIDER_RESPONSE_MAX_BYTES + 1),
          "content-type": "text/event-stream",
          "request-id": "anthropic-oversized-stream",
        },
      }),
    );
    const provider = new AnthropicMessagesProvider(
      { apiKey: "test-anthropic-key-with-more-than-twenty-characters" },
      "claude-sonnet-4-6",
      fetcher,
    );

    await expect(
      provider.create({
        instructions: "Answer concisely.",
        input: "Stream a result.",
        safetyIdentifier: "pc_test",
        onTextDelta: () => {},
      }),
    ).rejects.toThrow("Anthropic returned an oversized streaming response.");
    expect(cancellationReason).toBe("AI provider response body limit exceeded");
    expect(body.locked).toBe(false);
  });
});
