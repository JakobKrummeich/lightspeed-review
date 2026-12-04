import { contentText, createModels } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  Models,
  MutableModels,
} from "@earendil-works/pi-ai";
import { EXAMPLE_MODEL } from "../config.ts";
import type { ProviderConfig, ThinkingLevel } from "../config.ts";
import {
  LOGIN_PROVIDERS,
  layeredCredentialStore,
  lightspeedAuthStore,
  piAuthStore,
} from "./pi-auth.ts";
import { loadPiProviders } from "./pi-models.ts";
import { applyConfiguredProviders, applyPiProviders } from "./providers.ts";
import { appliedProviderEntries, currentProviderId } from "./renamed-providers.ts";
import { ReviewError, type ReviewErrorCode } from "../errors.ts";
import { openCall } from "../open-call.ts";

export interface GroupingCallInput {
  /** `provider/model-id`, exactly as written in `.lightspeed.conf.json`. */
  model: string;
  thinking: ThinkingLevel;
  providers?: Record<string, ProviderConfig>;
  /** The config's state dir, where `lightspeed login` keeps its own credentials. */
  stateDir: string;
  systemPrompt: string;
  messages: Message[];
  /** Injected in tests. Defaults to every built-in pi-ai provider. */
  models?: MutableModels;
  signal?: AbortSignal;
}

export interface GroupingCallResult {
  text: string;
  messages: Message[];
}

/**
 * One in-process pi-ai request. Grouping owns the prompts; this module only
 * resolves the configured model, runs the call and turns pi-ai's error-carrying
 * reply into a structured ReviewError.
 */
export async function runGroupingCall(input: GroupingCallInput): Promise<GroupingCallResult> {
  const models = input.models ?? (await builtinModels(input.stateDir));
  applyConfiguredProviders(models, input.providers);
  const model = resolveModel(models, input.model);
  const reply = await models.completeSimple(
    model,
    {
      systemPrompt: input.systemPrompt,
      messages: input.messages,
    },
    {
      ...(input.thinking === "off" ? {} : { reasoning: input.thinking }),
      // Always a signal of our own: without one, pi-ai's Mistral header timeout
      // becomes the signal the whole body streams under and cuts it off.
      signal: input.signal ?? new AbortController().signal,
    },
  );
  rejectFailedReply(reply, input);
  return { text: contentText(reply.content), messages: [...input.messages, reply] };
}

/**
 * Every builtin provider, authenticated the way this machine already is:
 * lightspeed's logins, then pi's credential file, then env vars. An install
 * that ran `lightspeed login` or can run `pi` needs no further setup.
 */
async function builtinModels(stateDir: string): Promise<MutableModels> {
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const credentials = layeredCredentialStore(lightspeedAuthStore(stateDir), piAuthStore());
  const models = createModels({ credentials });
  for (const provider of builtinProviders()) models.setProvider(provider);
  applyPiProviders(models, loadPiProviders());
  return models;
}

/**
 * A reference with no provider in it is a format mistake; a well-formed one no
 * provider has is a name to change. Told apart because the detail is what the
 * agent acts on: answering `model` must be `<provider>/<model-id>` to
 * `anthropic/claude-sonnet-4` blames the one part that was right, and the model
 * that does not exist goes unnamed.
 */
function resolveModel(models: Models, reference: string): Model<Api> {
  const separator = reference.indexOf("/");
  // A renamed provider's old id still resolves; `open`/`publish` print the edit.
  const providerId = currentProviderId(separator === -1 ? "" : reference.slice(0, separator));
  const modelId = reference.slice(separator + 1);
  const model = providerId === "" ? undefined : models.getModel(providerId, modelId);
  if (!model) {
    throw piError("pi_model_unknown", `unknown model \`${reference}\``, {
      detail:
        providerId === ""
          ? `\`model\` must be \`<provider>/<model-id>\`, e.g. ${EXAMPLE_MODEL}`
          : MODEL_FIX,
    });
  }
  return model;
}

/** The one edit that turns grouping back on, worded as the edit and not as the
 * rule: `model` is never defaulted, so there is always a line to change. */
export const MODEL_FIX = `set \`model\` in .lightspeed.conf.json to a model you can reach, e.g. ${EXAMPLE_MODEL}`;

/** pi-ai never throws for request failures — it returns a message with an error stop reason. */
function rejectFailedReply(reply: AssistantMessage, input: GroupingCallInput): void {
  if (reply.stopReason !== "error" && reply.stopReason !== "aborted") return;
  const reference = input.model;
  const detail = reply.errorMessage ?? `stopped with reason ${reply.stopReason}`;
  const endpoint = configuredEndpoint(input);
  if (reply.stopReason === "error") throw authError(detail, reference, endpoint);
  throw piError("pi_stream_failed", `the grouping request to \`${reference}\` failed`, {
    detail,
    endpoint,
  });
}

/**
 * The config's own endpoint, when it named one: a down proxy reads as any other
 * network failure, and the reviewer would never learn where the request really
 * went. The URL is the one non-secret part of a provider entry — key and
 * headers stay out of every message.
 */
function configuredEndpoint(input: GroupingCallInput): string | undefined {
  const providerId = currentProviderId(input.model.slice(0, input.model.indexOf("/")));
  const applied = appliedProviderEntries(input.providers ?? {}).find(({ id }) => id === providerId);
  if (applied?.entry.baseUrl === undefined) return undefined;
  return `Check that ${applied.entry.baseUrl} is reachable — it is \`providers.${applied.key}.baseUrl\` in .lightspeed.conf.json`;
}

function authError(detail: string, reference: string, endpoint?: string): ReviewError {
  if (looksUnconfigured(detail)) {
    return piError("pi_auth_missing", `no credentials for the provider behind \`${reference}\``, {
      detail,
      endpoint,
      suggestions: withLoginSuggestion(reference, [
        "Export the provider's credential, e.g. `export ANTHROPIC_OAUTH_TOKEN=…` or `export ANTHROPIC_API_KEY=…`",
        // Not "fell back": grouping rethrows this one error, so the command
        // failed before any round was posted (llm/grouping.ts).
        "Then re-run the `lightspeed open` or `lightspeed publish` that stopped on this error — it opened no round",
      ]),
    });
  }
  if (looksLikeAuthFailure(detail)) {
    return piError("pi_auth_failed", `\`${reference}\` rejected the request as unauthenticated`, {
      detail,
      endpoint,
      suggestions: withLoginSuggestion(reference, [
        "Authenticate the provider: `pi auth login <provider>` for one pi knows, or `providers.<id>.apiKey`/`headers` in .lightspeed.conf.json",
        "Then re-run the `lightspeed open` or `lightspeed publish` that fell back",
      ]),
    });
  }
  return piError("pi_stream_failed", `the grouping request to \`${reference}\` failed`, {
    detail,
    endpoint,
  });
}

/** The one-command fix goes first, when there is one: the three subscription
 * providers lightspeed can sign itself into. */
function withLoginSuggestion(
  reference: string,
  rest: [string, ...string[]],
): [string, ...string[]] {
  const providerId = reference.split("/")[0] ?? "";
  const supported: readonly string[] = LOGIN_PROVIDERS;
  if (!supported.includes(providerId)) return rest;
  return [
    `Run \`lightspeed login ${providerId}\` once, in your own terminal — it is human-run, never an agent's`,
    ...rest,
  ];
}

/**
 * No credential was found at all, as opposed to one the provider rejected: a
 * setup mistake the reviewer must be told about, not a bad key.
 */
function looksUnconfigured(message: string): boolean {
  return /\bnot configured\b|\bno (api[ _-]?key|credential)/i.test(message);
}

function looksLikeAuthFailure(message: string): boolean {
  return /\bapi[ _-]?key\b|unauthori[sz]ed|forbidden|credential|\b401\b|\b403\b/i.test(message);
}

function piError(
  code: ReviewErrorCode,
  message: string,
  options: { detail: string; suggestions?: [string, ...string[]]; endpoint?: string },
): ReviewError {
  const suggestions: [string, ...string[]] = options.suggestions ?? [
    "Check `model` and `thinking` in .lightspeed.conf.json",
    `Then re-run \`${openCall("<branch> [base]")}\``,
  ];
  return new ReviewError({
    code,
    message,
    detail: options.detail,
    suggestions: options.endpoint ? [options.endpoint, ...suggestions] : suggestions,
  });
}
