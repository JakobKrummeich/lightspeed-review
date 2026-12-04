import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai";
import type {
  Message,
  Model,
  MutableModels,
  Provider,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { runGroupingCall } from "../../src/llm/pi-client.ts";
import { ReviewError } from "../../src/errors.ts";
import { REACHABLE_MODELS } from "../../src/config.ts";
import type { ProviderConfig, ThinkingLevel } from "../../src/config.ts";

function fauxModels(
  responses: ReturnType<typeof fauxAssistantMessage>[],
  provider?: { id: string; model: string },
): {
  models: MutableModels;
  seen: { context: unknown; model?: Model<string> };
} {
  const seen: { context: unknown; model?: Model<string> } = { context: undefined };
  const faux = provider
    ? fauxProvider({ provider: provider.id, models: [{ id: provider.model }] })
    : fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(
    responses.map(
      (response) =>
        (context: TranscriptContext, _options: unknown, _state: unknown, model: Model<string>) => {
          seen.context = context;
          seen.model = model;
          return response;
        },
    ),
  );
  return { models, seen };
}

function call(
  models: MutableModels,
  messages: Message[],
  thinking: ThinkingLevel = "off",
  model = "faux/faux-1",
) {
  return runGroupingCall({
    model,
    thinking,
    stateDir: "/tmp/lsr",
    systemPrompt: "group these files",
    messages,
    models,
  });
}

const userMessage: Message = { role: "user", content: "here is the diff", timestamp: 0 };

async function callProvider(
  models: MutableModels,
  providers: Record<string, ProviderConfig>,
): Promise<ReviewError> {
  try {
    await runGroupingCall({
      model: "faux/faux-1",
      thinking: "off",
      stateDir: "/tmp/lsr",
      providers,
      systemPrompt: "group these files",
      messages: [userMessage],
      models,
    });
  } catch (error) {
    assert.ok(error instanceof ReviewError, `expected ReviewError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected runGroupingCall to throw");
}

test("returns the assistant text for a successful call", async () => {
  const { models } = fauxModels([fauxAssistantMessage('{"groups": []}')]);

  const result = await call(models, [userMessage]);

  assert.equal(result.text, '{"groups": []}');
});

test("returns the conversation extended by the assistant reply so it can be continued", async () => {
  const { models } = fauxModels([fauxAssistantMessage("first answer")]);

  const result = await call(models, [userMessage]);

  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages[0], userMessage);
  assert.equal(result.messages[1]?.role, "assistant");
});

test("passes the system prompt and messages to the model", async () => {
  const { models, seen } = fauxModels([fauxAssistantMessage("ok")]);

  await call(models, [userMessage]);

  const context = seen.context as TranscriptContext;
  assert.equal(getCurrentSystemPrompt(context.messages), "group these files");
  assert.deepEqual(withoutInitialSystemMessage(context.messages), [userMessage]);
});

test("an unknown provider reports pi_model_unknown", async () => {
  const { models } = fauxModels([fauxAssistantMessage("ok")]);

  await assert.rejects(
    () => call(models, [userMessage], "off", "nosuchprovider/model-x"),
    (error: unknown) => error instanceof ReviewError && error.code === "pi_model_unknown",
  );
});

/**
 * A well-formed name no provider has is a name to change, not a form to fix: the format rule as
 * detail was a false diagnosis of the one thing the agent had got right.
 */
test("an unknown model id on a known provider reports pi_model_unknown", async () => {
  const { models } = fauxModels([fauxAssistantMessage("ok")]);

  await assert.rejects(
    () => call(models, [userMessage], "off", "faux/not-a-model"),
    (error: unknown) => {
      assert.ok(error instanceof ReviewError);
      assert.equal(error.code, "pi_model_unknown");
      assert.equal(error.message, "unknown model `faux/not-a-model`");
      assert.equal(
        error.detail,
        "set `model` in .lightspeed.conf.json to a model you can reach," +
          " e.g. anthropic/claude-sonnet-5-5",
      );
      return true;
    },
  );
});

/**
 * pi-ai's catalog is the only authority on which ids exist, and it retires them
 * without a changelog line: 1.8.0 dropped `anthropic/claude-sonnet-4-5` while
 * every hint here still named it, so the fix a `pi_model_unknown` printed led
 * straight back to `pi_model_unknown`. Read from the builtin providers alone,
 * with no credential store: nothing here may reach the network.
 */
test("every model the hints name is one pi-ai's builtin catalog has", async () => {
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const models = createModels();
  for (const provider of builtinProviders()) models.setProvider(provider);

  for (const reference of REACHABLE_MODELS) {
    const separator = reference.indexOf("/");
    const model = models.getModel(reference.slice(0, separator), reference.slice(separator + 1));
    assert.ok(model, `${reference} is not in pi-ai's catalog`);
  }
});

/** No provider in the reference is the one case where the format really is wrong. */
test("a model without a provider prefix reports pi_model_unknown", async () => {
  const { models } = fauxModels([fauxAssistantMessage("ok")]);

  await assert.rejects(
    () => call(models, [userMessage], "off", "faux-1"),
    (error: unknown) => {
      assert.ok(error instanceof ReviewError);
      assert.equal(error.code, "pi_model_unknown");
      assert.match(error.detail ?? "", /`model` must be `<provider>\/<model-id>`/);
      return true;
    },
  );
});

test("a credential the provider rejects reports pi_auth_failed", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" }),
  ]);

  await assert.rejects(
    () => call(models, [userMessage]),
    (error: unknown) => error instanceof ReviewError && error.code === "pi_auth_failed",
  );
});

test("any other stream error reports pi_stream_failed carrying the provider message", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream 503" }),
  ]);

  await assert.rejects(
    () => call(models, [userMessage]),
    (error: unknown) =>
      error instanceof ReviewError &&
      error.code === "pi_stream_failed" &&
      error.detail === "upstream 503",
  );
});

test("an aborted request reports pi_stream_failed", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("partial", { stopReason: "aborted", errorMessage: "cancelled" }),
  ]);

  await assert.rejects(
    () => call(models, [userMessage]),
    (error: unknown) => error instanceof ReviewError && error.code === "pi_stream_failed",
  );
});

test("a configured provider decides where the grouping request is sent", async () => {
  const { models, seen } = fauxModels([fauxAssistantMessage("ok")]);

  await runGroupingCall({
    model: "faux/faux-1",
    thinking: "off",
    stateDir: "/tmp/lsr",
    providers: { faux: { baseUrl: "http://localhost:3001" } },
    systemPrompt: "group these files",
    messages: [userMessage],
    models,
  });

  assert.equal(seen.model?.baseUrl, "http://localhost:3001");
});

/** A down proxy fails like any network failure, so the message must name the URL tried: the
 * config points at one nothing else mentions. */
test("a failure against a configured provider names the URL the config chose", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." }),
  ]);

  const error = await callProvider(models, {
    faux: {
      baseUrl: "http://localhost:3001",
      apiKey: "the-secret-key",
      headers: { "x-corp-auth": "the-secret-header" },
    },
  });

  assert.equal(error.code, "pi_stream_failed");
  assert.ok(
    error.suggestions.some(
      (suggestion) =>
        suggestion.includes("http://localhost:3001") &&
        suggestion.includes("providers.faux.baseUrl"),
    ),
    `no suggestion named the endpoint: ${error.suggestions.join(" | ")}`,
  );
});

test("nothing a failure reports carries the credential it was configured with", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" }),
  ]);

  const error = await callProvider(models, {
    faux: {
      baseUrl: "http://localhost:3001",
      apiKey: "the-secret-key",
      headers: { "x-corp-auth": "the-secret-header" },
    },
  });

  const reported = [error.message, error.detail ?? "", ...error.suggestions].join(" ");
  assert.equal(error.code, "pi_auth_failed");
  assert.doesNotMatch(reported, /the-secret-key|the-secret-header/);
});

test("a missing credential for a login-capable provider suggests lightspeed login first", async () => {
  const { models } = fauxModels(
    [
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Provider is not configured: anthropic",
      }),
    ],
    { id: "anthropic", model: "claude-sonnet-5-5" },
  );

  await assert.rejects(
    () => call(models, [userMessage], "off", "anthropic/claude-sonnet-5-5"),
    (error: unknown) =>
      error instanceof ReviewError &&
      error.code === "pi_auth_missing" &&
      error.suggestions[0]?.includes("lightspeed login anthropic") === true &&
      error.suggestions.some((line) => line.includes("export")),
  );
});

/**
 * Missing credentials stop the round rather than degrade it, so the command
 * did not fall back: it failed, and nothing was posted.
 */
test("a missing credential's last help line says the command stopped, not that it fell back", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "Provider is not configured: anthropic",
    }),
  ]);

  await assert.rejects(
    () => call(models, [userMessage]),
    (error: unknown) => {
      assert.ok(error instanceof ReviewError);
      assert.equal(error.code, "pi_auth_missing");
      const last = error.suggestions.at(-1) ?? "";
      assert.doesNotMatch(last, /fell back/);
      assert.match(last, /re-run the `lightspeed open` or `lightspeed publish` that stopped/);
      assert.match(last, /no round/);
      return true;
    },
  );
});

test("a rejected credential for a login-capable provider suggests lightspeed login first", async () => {
  const { models } = fauxModels(
    [fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" })],
    { id: "github-copilot", model: "gpt-5" },
  );

  await assert.rejects(
    () => call(models, [userMessage], "off", "github-copilot/gpt-5"),
    (error: unknown) =>
      error instanceof ReviewError &&
      error.code === "pi_auth_failed" &&
      error.suggestions[0]?.includes("lightspeed login github-copilot") === true &&
      error.suggestions.some((line) => line.includes("pi auth login")),
  );
});

test("a provider lightspeed cannot log in to keeps the env suggestion first", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" }),
  ]);

  await assert.rejects(
    () => call(models, [userMessage]),
    (error: unknown) =>
      error instanceof ReviewError &&
      error.code === "pi_auth_failed" &&
      !error.suggestions.some((line) => line.includes("lightspeed login")),
  );
});

test("a provider with no credentials at all reports pi_auth_missing", async () => {
  const { models } = fauxModels([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "Provider is not configured: anthropic",
    }),
  ]);

  await assert.rejects(
    () => call(models, [userMessage]),
    (error: unknown) => error instanceof ReviewError && error.code === "pi_auth_missing",
  );
});

/** pi-ai 1.0.3 renamed `azure-openai-responses` to `azure`; a config written before still runs. */
test("a model under a renamed provider's old id resolves to the current provider", async () => {
  const { models, seen } = fauxModels([fauxAssistantMessage("ok")], {
    id: "azure",
    model: "gpt-5",
  });

  const result = await call(models, [userMessage], "off", "azure-openai-responses/gpt-5");

  assert.equal(result.text, "ok");
  assert.equal(seen.model?.provider, "azure");
  assert.equal(seen.model?.id, "gpt-5");
});

test("a failure names the provider entry that was applied, under whichever id either side used", async () => {
  for (const [model, providers, key, url] of [
    [
      "azure/gpt-5",
      { "azure-openai-responses": { baseUrl: "http://legacy" } },
      "azure-openai-responses",
      "http://legacy",
    ],
    [
      "azure-openai-responses/gpt-5",
      { azure: { baseUrl: "http://current" } },
      "azure",
      "http://current",
    ],
    [
      "azure-openai-responses/gpt-5",
      {
        azure: { baseUrl: "http://current" },
        "azure-openai-responses": { baseUrl: "http://legacy" },
      },
      "azure",
      "http://current",
    ],
  ] satisfies [string, Record<string, ProviderConfig>, string, string][]) {
    const { models } = fauxModels(
      [fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." })],
      { id: "azure", model: "gpt-5" },
    );
    const error: unknown = await runGroupingCall({
      model,
      thinking: "off",
      stateDir: "/tmp/lsr",
      providers,
      systemPrompt: "group these files",
      messages: [userMessage],
      models,
    }).then(
      () => assert.fail("expected runGroupingCall to throw"),
      (thrown: unknown) => thrown,
    );

    assert.ok(error instanceof ReviewError);
    const endpoint = error.suggestions.filter((suggestion) => suggestion.includes("baseUrl"));
    assert.deepEqual(
      endpoint.map((suggestion) => [
        suggestion.includes(url),
        suggestion.includes(`providers.${key}.baseUrl`),
      ]),
      [[true, true]],
      `${model} with ${Object.keys(providers).join(", ")}: ${error.suggestions.join(" | ")}`,
    );
  }
});

/**
 * pi-ai bounds only the wait for Mistral's response headers, and only when the call carries an
 * abort signal of its own: without one, its header timeout is the very signal the response body
 * streams under, so a long generation was cut off at the deadline mid-stream. The provider's
 * deadline is shortened here so the stream outlives it in a fraction of a second.
 */
test("a Mistral stream that outlives the header timeout still finishes", async () => {
  const chunk = (content: string, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "r1", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(chunk("one "));
    setTimeout(() => {
      response.write(chunk("two", "stop"));
      response.end("data: [DONE]\n\n");
    }, 600);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const mistral: Provider = mistralProvider();
    const models = createModels();
    models.setProvider({
      ...mistral,
      streamSimple: (model, context, options) =>
        mistral.streamSimple(model, context, { ...options, timeoutMs: 200 }),
    });

    const result = await runGroupingCall({
      model: "mistral/mistral-large-latest",
      thinking: "off",
      stateDir: "/tmp/lsr",
      providers: { mistral: { baseUrl: `http://127.0.0.1:${port}`, apiKey: "k" } },
      systemPrompt: "group these files",
      messages: [userMessage],
      models,
    });

    assert.equal(result.text, "one two");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
