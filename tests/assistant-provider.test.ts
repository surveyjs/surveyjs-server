import { afterEach, describe, expect, test, vi } from "vitest";
import { AiConfigurationError } from "../src/ai-config";
import { createAnthropicProvider, createAssistantProviderFromEnv, createOpenAIProvider } from "../src/assistant-provider";
import { events, postStep, stepBody } from "./assistant-helpers";

const tools = [{ name: "reply", description: "Shows text.", parameters: { type: "object", properties: { text: { type: "string" } } } }];
const messages: any[] = [{ role: "user", content: "<survey_data>\n{}\n</survey_data>" }];
const jsonResponse = (body: any) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("the OpenAI provider", () => {
  test("Chat Completions with forced tool use; the calls and usage read back", async () => {
    const sent: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({ choices: [{ message: { tool_calls: [{ id: "c1", function: { name: "reply", arguments: "{\"text\":\"hi\"}" } }] } }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
    });
    const out = await createOpenAIProvider("k", "gpt-test")({ system: "SYS", messages, tools, signal: new AbortController().signal });
    expect(sent[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect([sent[0].body.tool_choice, sent[0].body.messages[0], sent[0].body.tools[0].function.name]).toEqual(["required", { role: "system", content: "SYS" }, "reply"]);
    expect(out).toEqual({ toolCalls: [{ id: "c1", name: "reply", args: { text: "hi" } }], usage: { inputTokens: 7, outputTokens: 3 } });
  });
  test("a refusal fails the call instead of an empty answer", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I can't help with that." } }] }));
    await expect(createOpenAIProvider("k", "gpt-test")({ system: "SYS", messages, tools, signal: new AbortController().signal }))
      .rejects.toThrow("The model declined the request: I can't help with that.");
  });
  test("the Responses API with a reasoning effort: an answer cut off by max_output_tokens fails the call", async () => {
    const sent: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({ status: "incomplete", error: null, incomplete_details: { reason: "max_output_tokens" }, output: [] });
    });
    await expect(createOpenAIProvider("k", "gpt-test", "low")({ system: "SYS", messages, tools, signal: new AbortController().signal }))
      .rejects.toThrow("cut off");
    expect([sent[0].url, sent[0].body.store, sent[0].body.tool_choice, sent[0].body.tools[0].strict, sent[0].body.instructions])
      .toEqual(["https://api.openai.com/v1/responses", false, "required", false, "SYS"]);
  });
});

describe("the Anthropic provider", () => {
  test("claude-opus-5-5, tool_choice auto, refusal fallbacks; tool_use blocks become calls", async () => {
    const sent: any[] = [];
    vi.stubGlobal("fetch", async (url: any, init: any) => {
      sent.push({ url: String(url), body: JSON.parse(init.body), headers: new Headers(init.headers) });
      return jsonResponse({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu1", name: "reply", input: { text: "hi" } }], usage: { input_tokens: 9, output_tokens: 4 } });
    });
    const out = await createAnthropicProvider("test-key")({ system: "SYS", messages, tools, signal: new AbortController().signal });
    const body = sent[0].body;
    expect([body.model, body.tool_choice, body.fallbacks, body.output_config, body.tools[0].input_schema]).toEqual(["claude-opus-5-5", { type: "auto" }, "default", { effort: "low" }, tools[0].parameters]);
    expect(sent[0].headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(out).toEqual({ toolCalls: [{ id: "tu1", name: "reply", args: { text: "hi" } }], usage: { inputTokens: 9, outputTokens: 4 } });
  });
  test("the request goes to the Messages API with the key and the API version", async () => {
    const sent: any[] = [];
    vi.stubGlobal("fetch", async (url: any, init: any) => {
      sent.push({ url: String(url), method: init.method, body: JSON.parse(init.body), headers: new Headers(init.headers) });
      return jsonResponse({ stop_reason: "tool_use", content: [], usage: { input_tokens: 1, output_tokens: 1 } });
    });
    await createAnthropicProvider("some-key", "claude-sonnet-5-5")({ system: "SYS", messages, tools, signal: new AbortController().signal });
    expect([sent[0].method, sent[0].url]).toEqual(["POST", "https://api.anthropic.com/v1/messages"]);
    expect(["x-api-key", "anthropic-version", "content-type"].map(name => sent[0].headers.get(name))).toEqual(["some-key", "2026-10-21", "application/json"]);
    expect([sent[0].body.model, sent[0].body.max_tokens]).toEqual(["claude-sonnet-5-5", 16000]);
  });
  test("a refusal fails the call; the step gets LLM_UNAVAILABLE with its text", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ id: "msg_2", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "refusal",
      stop_details: { category: "cyber" }, content: [], usage: { input_tokens: 9, output_tokens: 0 } }));
    const provider = createAnthropicProvider("test-key");
    await expect(provider({ system: "SYS", messages, tools, signal: new AbortController().signal }), "#provider").rejects.toThrow("The model declined the request: cyber");
    const r = await postStep({ provider }, stepBody());
    expect(events(r.text).find(e => e.type === "error")?.data.error, "#step").toEqual({ code: "LLM_UNAVAILABLE", message: "The model provider failed: The model declined the request: cyber" });
  });
  test("a refused or cut-off step is still metered: onUsage gets the usage of the failed call", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ id: "msg_4", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "max_tokens",
      content: [{ type: "tool_use", id: "tu3", name: "reply", input: {} }], usage: { input_tokens: 5000, output_tokens: 16000 } }));
    const usages: any[] = [];
    const r = await postStep({ provider: createAnthropicProvider("test-key"), onUsage: u => usages.push(u.usage) }, stepBody());
    expect(events(r.text).find(e => e.type === "error")?.data.error.code, "#step").toBe("LLM_UNAVAILABLE");
    expect(usages, "#metered").toEqual([{ inputTokens: 5000, outputTokens: 16000 }]);
  });
  test("a tool result and the next user text go in one user turn, the result first", async () => {
    const sent: any[] = [];
    vi.stubGlobal("fetch", async (url: any, init: any) => {
      sent.push(JSON.parse(init.body));
      return jsonResponse({ id: "msg_3", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu2", name: "reply", input: { text: "ok" } }], usage: { input_tokens: 1, output_tokens: 1 } });
    });
    const history: any[] = [
      { role: "user", content: "U1" },
      { role: "assistant", toolCalls: [{ id: "c1", name: "reply", args: { text: "?" } }] },
      { role: "tool", toolCallId: "c1", content: "STUB" },
      { role: "user", content: "U2" },
    ];
    await createAnthropicProvider("test-key")({ system: "SYS", messages: history, tools, signal: new AbortController().signal });
    expect(sent[0].messages).toEqual([
      { role: "user", content: [{ type: "text", text: "U1" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "reply", input: { text: "?" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "STUB" }, { type: "text", text: "U2" }] },
    ]);
  });
});

describe("an HTTP error of a model API", () => {
  test.each([
    ["OpenAI", () => createOpenAIProvider("k", "gpt-test")],
    ["Anthropic", () => createAnthropicProvider("k")]
  ])("%s: fails the call with the message and the status of the API", async (_, create) => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ type: "error", error: { message: "Overloaded" } }), { status: 529 }));
    await expect(create()({ system: "SYS", messages, tools, signal: new AbortController().signal })).rejects.toMatchObject({ message: "Overloaded", status: 529 });
  });
  test.each([
    ["OpenAI", () => createOpenAIProvider("k", "gpt-test")],
    ["Anthropic", () => createAnthropicProvider("k")]
  ])("%s: an answer that is not JSON is reported by its status", async (name, create) => {
    vi.stubGlobal("fetch", async () => new Response("<html>Bad gateway</html>", { status: 502 }));
    await expect(create()({ system: "SYS", messages, tools, signal: new AbortController().signal })).rejects.toMatchObject({ message: `${name} HTTP 502`, status: 502 });
  });
  test("aborting a step aborts the request to the model", async () => {
    vi.stubGlobal("fetch", (_: string, init: any) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))));
    for (const provider of [createOpenAIProvider("k", "gpt-test"), createAnthropicProvider("k")]) {
      const abort = new AbortController();
      const answer = provider({ system: "SYS", messages, tools, signal: abort.signal });
      abort.abort();
      await expect(answer).rejects.toThrow("aborted");
    }
  });
});

describe("createAssistantProviderFromEnv", () => {
  // Calls the model and returns the request it got
  async function requestOf(env: any): Promise<{ url: string, model: string, effort?: string, key: string }> {
    let request: any;
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      const headers = new Headers(init.headers);
      request = { url, model: body.model, effort: body.reasoning?.effort, key: headers.get("x-api-key") || headers.get("authorization") };
      return jsonResponse({ choices: [], output: [], content: [] });
    });
    await createAssistantProviderFromEnv(env)({ system: "SYS", messages, tools, signal: new AbortController().signal }).catch(() => { });
    return request;
  }
  const anthropicUrl = "https://api.anthropic.com/v1/messages";
  const errorOf = (env: any): Error => {
    try { createAssistantProviderFromEnv(env); } catch(e: any) { return e; }
    throw new Error("no error");
  };

  test("the provider whose key is set, shared with /extract; Anthropic has a default model", async () => {
    expect(await requestOf({ ANTHROPIC_API_KEY: "a" })).toEqual({ url: anthropicUrl, model: "claude-opus-5-5", key: "a" });
    expect(await requestOf({ OPENAI_API_KEY: "o", AI_ASSISTANT_MODEL: "gpt-test" }))
      .toEqual({ url: "https://api.openai.com/v1/chat/completions", model: "gpt-test", key: "Bearer o" });
  });
  test("AI_ASSISTANT_PROVIDER goes before AI_PROVIDER, AI_PROVIDER goes before the keys", async () => {
    const keys = { OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" };
    expect((await requestOf({ ...keys, AI_PROVIDER: "anthropic" })).url).toBe(anthropicUrl);
    expect((await requestOf({ ...keys, AI_PROVIDER: "ollama", AI_ASSISTANT_PROVIDER: " Anthropic " })).url).toBe(anthropicUrl);
  });
  test("AI_ASSISTANT_REASONING_EFFORT turns on the Responses API of OpenAI", async () => {
    expect(await requestOf({ OPENAI_API_KEY: "o", AI_ASSISTANT_MODEL: "gpt-test", AI_ASSISTANT_REASONING_EFFORT: "low" }))
      .toEqual({ url: "https://api.openai.com/v1/responses", model: "gpt-test", effort: "low", key: "Bearer o" });
  });
  test("AI_MODEL is the model of /extract, the assistant does not use it", async () => {
    expect((await requestOf({ ANTHROPIC_API_KEY: "a", AI_MODEL: "other" })).model).toBe("claude-opus-5-5");
  });
  test.each([
    [{}, "AI provider is not configured"],
    [{ AI_ASSISTANT_PROVIDER: "anthropic", OPENAI_API_KEY: "o" }, "ANTHROPIC_API_KEY is not set"],
    [{ OPENAI_API_KEY: "o" }, "AI_ASSISTANT_MODEL is not set"],
    [{ AI_ASSISTANT_PROVIDER: "other" }, "Unknown AI_ASSISTANT_PROVIDER \"other\". Supported providers: openai, anthropic"],
    // Ollama is a provider of /extract only
    [{ AI_PROVIDER: "ollama" }, "The assistant does not support \"ollama\". Set AI_ASSISTANT_PROVIDER to one of: openai, anthropic"]
  ])("%j is a configuration error", (env, message) => {
    const error = errorOf(env);
    expect(error).toBeInstanceOf(AiConfigurationError);
    expect(error.message).toContain(message);
  });
});
