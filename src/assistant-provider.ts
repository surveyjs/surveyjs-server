import {
  AIAdapterAnswer, fromAnthropicResponse, fromOpenAIChatResponse, fromOpenAIResponsesResponse,
  toAnthropicRequest, toOpenAIChatRequest, toOpenAIResponsesRequest
} from "survey-core/ai/adapters";
import { AiConfigurationError, chooseProvider, readVariable } from "./ai-config";
import { AIProvider } from "./assistant-handler";

const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
const SUPPORTED_PROVIDERS = ["openai", "anthropic"];

async function post(apiName: string, url: string, headers: { [name: string]: string }, body: object, signal: AbortSignal): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.message || `${apiName} HTTP ${res.status}`), { status: res.status });
  return data;
}

// A refused or cut-off answer is paid for as well, so the error carries its usage
function getAnswer(answer: AIAdapterAnswer) {
  if ("error" in answer) throw Object.assign(new Error(answer.error), { usage: answer.usage });
  return answer;
}

/**
 * Without `reasoningEffort`, the assistant uses the Chat Completions API. Reasoning models accept
 * function tools with an effort only in the Responses API.
 */
export function createOpenAIProvider(apiKey: string, model: string, reasoningEffort?: string): AIProvider {
  const send = (endpoint: string, body: object, signal: AbortSignal) =>
    post("OpenAI", "https://api.openai.com/v1/" + endpoint, { Authorization: `Bearer ${apiKey}` }, body, signal);

  return async ({ signal, ...prompt }) => {
    if (reasoningEffort) {
      return getAnswer(fromOpenAIResponsesResponse(await send("responses", {
        model,
        reasoning: { effort: reasoningEffort },
        parallel_tool_calls: true,
        // Each step contains the whole conversation
        store: false,
        ...toOpenAIResponsesRequest(prompt)
      }, signal)));
    }
    return getAnswer(fromOpenAIChatResponse(await send("chat/completions", {
      model,
      temperature: 0.2,
      parallel_tool_calls: true,
      ...toOpenAIChatRequest(prompt)
    }, signal)));
  };
}

export function createAnthropicProvider(apiKey: string, model: string = DEFAULT_ANTHROPIC_MODEL): AIProvider {
  const headers = {
    "x-api-key": apiKey,
    "anthropic-version": "2026-10-21",
    "anthropic-beta": "server-side-fallback-2026-07-01"
  };
  return async ({ signal, ...prompt }) => getAnswer(fromAnthropicResponse(await post("Anthropic", "https://api.anthropic.com/v1/messages", headers, {
    model,
    max_tokens: 16000,
    // If the model declines a request, the API passes the request to another model
    fallbacks: "default",
    output_config: { effort: "low" },
    ...toAnthropicRequest(prompt)
  }, signal)));
}

export function createAssistantProviderFromEnv(env: NodeJS.ProcessEnv = process.env): AIProvider {
  const sharedName = readVariable(env, "AI_PROVIDER").toLowerCase();
  if (sharedName && !SUPPORTED_PROVIDERS.includes(sharedName) && !readVariable(env, "AI_ASSISTANT_PROVIDER")) {
    throw new AiConfigurationError(`The assistant does not support "${sharedName}". Set AI_ASSISTANT_PROVIDER to one of: ${SUPPORTED_PROVIDERS.join(", ")}`);
  }
  const { name, apiKey } = chooseProvider(env, ["AI_ASSISTANT_PROVIDER", "AI_PROVIDER"], SUPPORTED_PROVIDERS);
  const model = readVariable(env, "AI_ASSISTANT_MODEL");
  if (name === "anthropic") return createAnthropicProvider(apiKey, model || undefined);
  if (!model) throw new AiConfigurationError("AI_ASSISTANT_MODEL is not set. The assistant has no default OpenAI model");
  return createOpenAIProvider(apiKey, model, readVariable(env, "AI_ASSISTANT_REASONING_EFFORT") || undefined);
}
