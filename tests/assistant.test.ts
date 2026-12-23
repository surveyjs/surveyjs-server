import { describe, test, expect, afterEach, vi } from "vitest";
import { AIStepClient } from "survey-core/ai";
import { surveyCorePrompts } from "survey-core/ai/prompts";
import { AIProvider } from "../src/assistant-handler";
import { settings } from "../src/settings";
import { events, recorder, stepBody } from "./assistant-helpers";
import { ITestServer, startServer } from "./test-server";

const defaultSettings = { ...settings };
const servers: ITestServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  Object.assign(settings, defaultSettings);
  await Promise.all(servers.splice(0).map(server => server.close()));
});

const reply = { id: "r1", name: "reply", args: { kind: "info", text: "ok" } };
const outline = { id: "t1", name: "get_outline", args: { budget: 1000 } };

interface IServerOptions {
  provider?: AIProvider;
  env?: { [name: string]: string };
}

/** Starts the server with a model that answers "ok" unless there is another one. Keys of the developer's machine are not used. */
async function start({ provider = recorder([[reply]]).provider, env = {} }: IServerOptions = {}): Promise<string> {
  settings.createAssistantProvider = () => provider;
  return await startWithEnv(env);
}

async function startWithEnv(env: { [name: string]: string }): Promise<string> {
  const names = ["PROVIDER", "MODEL", "REASONING_EFFORT", "SIGNING_KEY", "SERVICE_TOKEN", "ALLOWED_ORIGINS", "RATE_LIMIT"].map(name => "AI_ASSISTANT_" + name);
  for (const name of [...names, "AI_PROVIDER", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "TRUST_PROXY"]) vi.stubEnv(name, env[name] || "");
  const server = await startServer();
  servers.push(server);
  return server.url;
}

async function post(url: string, body: any = stepBody(), headers: { [name: string]: string } = {}) {
  const res = await fetch(url + "/ai/step", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body)
  });
  const text = await res.text();
  const isJson = (res.headers.get("content-type") || "").includes("application/json");
  return { status: res.status, headers: res.headers, text, body: isJson ? JSON.parse(text) : undefined };
}

describe("/ai/step", () => {
  test("the client of the SurveyJS libraries runs a request of two steps", async () => {
    const model = recorder([[outline], [reply]]);
    const client = new AIStepClient(await start({ provider: model.provider }) + "/ai/");
    const messages: any[] = [{ role: "user", text: "Which questions are there?", context: {} }];
    const step = async (index: number) => {
      const received: any[] = [];
      await client.send(stepBody({ contextType: "expression", step: index, messages }), {}, event => received.push(event));
      return received;
    };

    const first = await step(0);
    expect(first.map(event => event.type)).toEqual(["status", "tool_call", "assistant", "done"]);
    expect(first[1].call).toEqual(outline);

    messages.push(first[2].message, { role: "tool", toolCallId: "t1", name: "get_outline", result: { ok: true, data: { pages: [] } } });
    const second = await step(1);
    expect(second.map(event => event.type)).toEqual(["status", "reply", "assistant", "done"]);
    expect(second[1].call.args.text).toBe("ok");
    expect(model.inputs).toHaveLength(2);
  });

  test("events are sent as they appear, not at the end of the step", async () => {
    let answer: () => void = () => { };
    const provider: AIProvider = () => new Promise(resolve => { answer = () => resolve({ toolCalls: [reply] }); });
    const url = await start({ provider });
    const res = await fetch(url + "/ai/step", { method: "POST", body: JSON.stringify(stepBody()) });
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(events(first)).toEqual([{ type: "status", data: { phase: "thinking" } }]);
    answer();
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
    expect(events(rest).map(event => event.type)).toEqual(["reply", "assistant", "done"]);
  });

  test("a client that goes away stops the model", async () => {
    let started: () => void = () => { };
    let stopped: () => void = () => { };
    const isStarted = new Promise<void>(resolve => { started = resolve; });
    const isStopped = new Promise<void>(resolve => { stopped = resolve; });
    const provider: AIProvider = ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { stopped(); reject(new Error("aborted")); });
      started();
    });
    const url = await start({ provider });
    const client = new AbortController();
    const res = await fetch(url + "/ai/step", { method: "POST", body: JSON.stringify(stepBody()), signal: client.signal });
    await isStarted;
    client.abort();
    await isStopped;
    await expect(res.text()).rejects.toThrow();
  });

  test("a client that goes away while its user is checked does not start the model", async () => {
    const model = recorder([[reply]]);
    let allow: () => void = () => { };
    let started: () => void = () => { };
    const isStarted = new Promise<void>(resolve => { started = resolve; });
    let gone: () => void = () => { };
    const isGone = new Promise<void>(resolve => { gone = resolve; });
    settings.assistantOptions = {
      auth: req => new Promise(resolve => {
        allow = () => resolve({ ok: true });
        req.signal.addEventListener("abort", () => gone());
        started();
      })
    };
    const url = await start({ provider: model.provider });
    const client = new AbortController();
    const res = fetch(url + "/ai/step", { method: "POST", body: JSON.stringify(stepBody()), signal: client.signal });
    await isStarted;
    client.abort();
    await expect(res).rejects.toThrow();
    await isGone;
    allow();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(model.inputs).toHaveLength(0);
  });

  test("a step may be larger than the default body limit; a too large one is refused in the protocol's format", async () => {
    const url = await start();
    const bodyOf = (size: number) => stepBody({ messages: [{ role: "user", text: "hello", context: { pad: "x".repeat(size) } }] });
    expect((await post(url, bodyOf(200_000))).status).toBe(200);
    for (const size of [300_000, 2_000_000]) {
      const res = await post(url, bodyOf(size));
      expect([res.status, res.body]).toEqual([400, { code: "INVALID_REQUEST", message: "Request too large." }]);
    }
  });

  test("malformed JSON and an empty body are refused in the protocol's format", async () => {
    const url = await start();
    for (const body of ["{ \"messages\": ", ""]) {
      const res = await post(url, body);
      expect([res.status, res.body]).toEqual([400, { code: "INVALID_REQUEST", message: "Invalid JSON." }]);
    }
  });

  test("another method returns 405, another path returns 404", async () => {
    const url = await start();
    const get = await fetch(url + "/ai/step");
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST, OPTIONS"]);
    expect((await fetch(url + "/ai/other", { method: "POST" })).status).toBe(404);
  });

  test("without an AI provider, steps return 503 and the other endpoints work", async () => {
    const url = await startWithEnv({});
    const res = await post(url);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("LLM_UNAVAILABLE");
    expect(res.body.message).toContain("AI provider is not configured");
    expect((await fetch(url + "/health")).status).toBe(200);
  });
});

describe("/ai/step: pages of other sites", () => {
  test.each([
    ["the page of the same host", (url: string) => url],
    ["a development server", () => "http://localhost:5173"],
    ["a development server by its address", () => "http://127.0.0.1:8080"],
    ["an origin of AI_ASSISTANT_ALLOWED_ORIGINS", () => "https://forms.example.com"],
    ["another origin of AI_ASSISTANT_ALLOWED_ORIGINS", () => "https://admin.example.com:8443"]
  ])("%s is served", async (_, getOrigin) => {
    const url = await start({ env: { AI_ASSISTANT_ALLOWED_ORIGINS: "https://forms.example.com/, https://ADMIN.example.com:8443" } });
    const origin = getOrigin(url);
    const res = await post(url, stepBody(), { Origin: origin });
    expect([res.status, res.headers.get("access-control-allow-origin"), res.headers.get("vary")]).toEqual([200, origin, "Origin"]);
  });

  test.each([
    ["https://evil.example"], ["https://forms.example.com.evil.example"], ["http://forms.example.com"], ["http://localhost.evil.example"], ["null"]
  ])("%s is refused before the model is called; the page can read why", async (origin) => {
    const model = recorder([[reply]]);
    const url = await start({ provider: model.provider, env: { AI_ASSISTANT_ALLOWED_ORIGINS: "https://forms.example.com" } });
    // A "simple" request, which a browser sends without a preflight request
    const res = await post(url, stepBody(), { Origin: origin, "Content-Type": "text/plain" });
    expect([res.status, res.body.code, res.headers.get("access-control-allow-origin")]).toEqual([403, "AUTH_FAILED", origin]);
    expect(res.body.message).toContain("AI_ASSISTANT_ALLOWED_ORIGINS");
    expect(model.inputs).toHaveLength(0);
  });

  test("a page cannot pretend to be of the same host with X-Forwarded-Host", async () => {
    for (const TRUST_PROXY of ["", "1"]) {
      const model = recorder([[reply]]);
      const url = await start({ provider: model.provider, env: { TRUST_PROXY } });
      const res = await post(url, stepBody(), { Origin: "https://evil.example", "X-Forwarded-Host": "evil.example" });
      expect([res.status, model.inputs.length], `TRUST_PROXY=${TRUST_PROXY}`).toEqual([403, 0]);
    }
  });

  test("a preflight request allows the headers that the page asks for", async () => {
    const url = await start();
    const res = await fetch(url + "/ai/step", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,x-my-session" }
    });
    expect(res.status).toBe(204);
    expect(["origin", "methods", "headers"].map(name => res.headers.get("access-control-allow-" + name)))
      .toEqual(["http://localhost:5173", "POST, OPTIONS", "content-type,x-my-session"]);
  });

  test("a page can read an error", async () => {
    const url = await start();
    const res = await post(url, "{", { Origin: "http://localhost:5173" });
    expect([res.status, res.headers.get("access-control-allow-origin")]).toEqual([400, "http://localhost:5173"]);
  });
});

describe("/ai/step: the rate limit", () => {
  test("AI_ASSISTANT_RATE_LIMIT is the number of steps per minute of one client", async () => {
    const model = recorder([[reply]]);
    const url = await start({ provider: model.provider, env: { AI_ASSISTANT_RATE_LIMIT: "2", TRUST_PROXY: "1" } });
    const from = (ip: string) => post(url, stepBody(), { "X-Forwarded-For": ip, Origin: "http://localhost:5173" });
    expect([(await from("2001:db8:1:2::1")).status, (await from("2001:db8:1:2::2")).status]).toEqual([200, 200]);
    const refused = await from("2001:db8:1:2::3");
    expect([refused.status, refused.body.code, refused.body.retryAfterSec]).toEqual([429, "RATE_LIMITED", 30]);
    expect(refused.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(model.inputs).toHaveLength(2);
    expect((await from("203.0.113.7")).status).toBe(200);
  });

  test("60 steps by default and if the value is not a number", async () => {
    for (const value of ["", "many"]) {
      const url = await start({ env: { AI_ASSISTANT_RATE_LIMIT: value } });
      const statuses = [];
      for (let i = 0; i < 61; i++) statuses.push((await post(url, "{")).status);
      expect([statuses.filter(status => status === 400).length, statuses[60]]).toEqual([60, 429]);
    }
  });
});

describe("/ai/step: AI_ASSISTANT_SERVICE_TOKEN", () => {
  const token = "t".repeat(32);

  test("a step without the token is refused before the model is called", async () => {
    const model = recorder([[reply]]);
    const url = await start({ provider: model.provider, env: { AI_ASSISTANT_SERVICE_TOKEN: token } });
    for (const authorization of ["", token, "Bearer short", "Bearer " + "x".repeat(32), "Basic " + token]) {
      const res = await post(url, stepBody(), { Authorization: authorization });
      expect([res.status, res.body], authorization).toEqual([401, { code: "AUTH_FAILED", message: "Not authorized." }]);
    }
    expect(model.inputs).toHaveLength(0);
    expect((await post(url, stepBody(), { Authorization: "bearer  " + token })).status).toBe(200);
  });

  test("a backend with the token checks its users itself: no limits and no origins", async () => {
    const url = await start({ env: { AI_ASSISTANT_SERVICE_TOKEN: token, AI_ASSISTANT_RATE_LIMIT: "1" } });
    for (let i = 0; i < 3; i++) {
      expect((await post(url, stepBody(), { Authorization: "Bearer " + token, Origin: "https://app.example.com" })).status).toBe(200);
    }
  });

  test("onUsage gets the user from X-SurveyJS-AI-User; without the token anyone could send this header", async () => {
    const users: any[] = [];
    settings.assistantOptions = { onUsage: ({ userId, usage }) => users.push([userId, usage.inputTokens]) };
    const headers = { Authorization: "Bearer " + token, "X-SurveyJS-AI-User": "u1" };
    await post(await start({ env: { AI_ASSISTANT_SERVICE_TOKEN: token } }), stepBody(), headers);
    await post(await start(), stepBody(), headers);
    expect(users).toEqual([["u1", 1], [undefined, 1]]);
  });
});

describe("/ai/step: settings", () => {
  test("assistantOptions.auth checks the user of a step", async () => {
    settings.assistantOptions = { auth: async (req, body) => ({ ok: req.headers.get("x-my-session") === "s1" && body.contextType === "property" }) };
    const url = await start();
    expect((await post(url)).status).toBe(401);
    expect((await post(url, stepBody(), { "X-My-Session": "s1" })).status).toBe(200);
  });

  test("assistantPrompts: with survey-core's prompts only, Survey Creator is not served", async () => {
    settings.assistantPrompts = surveyCorePrompts;
    const url = await start();
    const filter = { kind: "filter", currentValue: "", locales: { survey: "en" }, fields: [] };
    expect((await post(url, stepBody({ contextType: "filter", messages: [{ role: "user", text: "adults", context: filter }] }))).status).toBe(200);
    const res = await post(url, stepBody({ contextType: "expression" }));
    expect([res.status, res.body.code]).toEqual([400, "CONTEXT_TYPE_UNSUPPORTED"]);
  });

  test("a conversation goes on at another instance only if both have the same AI_ASSISTANT_SIGNING_KEY", async () => {
    const statusAtAnother = async (env: { [name: string]: string }) => {
      const { provider } = recorder([[outline]]);
      const [first, second] = [await start({ provider, env }), await start({ provider, env })];
      const messages = [{ role: "user", text: "hello", context: {} }];
      const turn = events((await post(first, stepBody({ contextType: "expression", messages }))).text).find(event => event.type === "assistant");
      const result = { role: "tool", toolCallId: "t1", name: "get_outline", result: { ok: true, data: {} } };
      const res = await post(second, stepBody({ contextType: "expression", step: 1, messages: [...messages, turn?.data.message, result] }));
      return [res.status, res.body?.code];
    };
    expect(await statusAtAnother({ AI_ASSISTANT_SIGNING_KEY: "k".repeat(32) })).toEqual([200, undefined]);
    expect(await statusAtAnother({})).toEqual([400, "HISTORY_TAMPERED"]);
  });
});
