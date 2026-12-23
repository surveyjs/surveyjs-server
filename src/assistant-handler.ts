import { createHmac, timingSafeEqual } from "crypto";
import { mergeAIPrompts, prepareAIStep, runAIStep } from "survey-core/ai";
import type {
  AIErrorBody, AIPromptBundle, AIPromptSet, AIProviderMessage, AIProviderTool, AIStepAssistantMessage, AIStepRequest, AIToolCall
} from "survey-core/ai";

export interface IAIUsage {
  inputTokens: number;
  outputTokens: number;
}

/** An answer of a model that can't be used, for example, a refusal. The text of this error is shown to the user. */
export class AIAnswerError extends Error {
  constructor(message: string, public readonly usage?: IAIUsage) {
    super(message);
  }
}

/**
 * Calls an AI model. If the model has declined the request or its answer was cut off, throw `AIAnswerError`.
 * The text of any other error stays on the server, and the user sees only its `status`, the HTTP status of the model API.
 */
export type AIProvider = (input: { system: string, messages: AIProviderMessage[], tools: AIProviderTool[], signal: AbortSignal }) =>
  Promise<{ toolCalls: Array<{ id: string, name: string, args: any }>, usage?: IAIUsage }>;

export interface AIHandlerOptions {
  /** The prompts of the features to serve. They are checked when the handler is created. */
  prompts: AIPromptBundle | AIPromptBundle[];
  provider: AIProvider;
  /** Signs the turns of the assistant, which the client sends back with each step. */
  signingKey: string;
  /** Checks who sends a step. `body.contextType` is `"filter"` for a form filter; the other types belong to Survey Creator. */
  auth?: (req: Request, body: AIStepRequest) => Promise<{ ok: boolean, userId?: string }>;
  rateLimit?: (ctx: { userId?: string, body: AIStepRequest }) => Promise<{ ok: true } | { ok: false, retryAfterSec: number }>;
  /**
   * Reports the tokens of each step, including the steps that failed after the model had answered.
   * The function may be asynchronous. Its errors are written to the console and don't affect the answer.
   */
  onUsage?: (ctx: { userId?: string, requestId: string, step: number, contextType: string, client: string, usage: IAIUsage }) => void;
  /** Default value: 60000 */
  stepTimeoutMs?: number;
  /**
   * Gets codes, tool names and lengths only: never the text of a user, a form, or a model.
   * Errors of this function are handled in the same way as the errors of `onUsage`.
   */
  log?: (event: object) => void;
}

const DEFAULT_STEP_TIMEOUT_MS = 60_000;

function canonicalJSON(value: any): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJSON).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJSON(value[key])).join(",") + "}";
  }
  return JSON.stringify(value ?? null);
}

interface ISignedTurn {
  conversationId: string;
  requestId: string;
  step: number;
  toolCalls: AIToolCall[];
  loadedInstructions: string[];
}

function getMac(key: string, turn: ISignedTurn): string {
  return createHmac("sha256", key).update(canonicalJSON(turn)).digest("base64url");
}

function sign(key: string, turn: ISignedTurn): string {
  return `${turn.requestId}.${turn.step}.${getMac(key, turn)}`;
}

/** Returns the request id of a turn that this server signed. */
function verify(key: string, conversationId: string, message: AIStepAssistantMessage): string | undefined {
  const parts = String(message.sig || "").split(".");
  if (parts.length !== 3) return undefined;
  const [requestId, step, mac] = parts;
  const expected = Buffer.from(getMac(key, {
    conversationId, requestId, step: Number(step), toolCalls: message.toolCalls, loadedInstructions: message.loadedInstructions || []
  }));
  const actual = Buffer.from(mac);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? requestId : undefined;
}

type Caps = { [name: string]: number };

// Without one of these limits in a prompt bundle, the server would not limit anything
const ENFORCED_CAPS = ["requestBytes", "messages", "userText", "toolResultBytes", "toolCallsPerStep"];

function isLimit(value: any): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function checkLimits(prompts: AIPromptSet): void {
  const types = Object.keys(prompts.contexts);
  if (types.length === 0) throw new Error("prompts: no context to serve");
  for (const type of types) {
    const limits = prompts.contexts[type].limits;
    const missing = ENFORCED_CAPS.filter(name => !isLimit(limits.caps[name]));
    if (!isLimit(limits.maxSteps)) missing.unshift("maxSteps");
    if (missing.length) throw new Error(`prompts: the context "${type}" has no ${missing.join(", ")} in its limits`);
  }
}

/** The limits of a context. An unknown context gets the strictest ones: it is refused later, after the authorization. */
function getCaps(prompts: AIPromptSet, contextType: any): Caps {
  if (typeof contextType === "string" && Object.prototype.hasOwnProperty.call(prompts.contexts, contextType)) {
    return prompts.contexts[contextType].limits.caps;
  }
  const strictest: Caps = {};
  for (const type of Object.keys(prompts.contexts)) {
    const caps: Caps = prompts.contexts[type].limits.caps;
    for (const name of Object.keys(caps)) {
      strictest[name] = Math.min(strictest[name] ?? Infinity, caps[name]);
    }
  }
  return strictest;
}

function isLocaleCode(value: any): boolean {
  return value === undefined || typeof value === "string" && /^[A-Za-z0-9_-]{0,35}$/.test(value);
}

/** Returns what is wrong with a request. */
function findRequestError(body: any, caps: Caps): string | undefined {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages) || body.messages.length === 0) return "messages missing";
  if (typeof body.protocol !== "string") return "protocol missing";
  const client = body.client;
  if (!client || typeof client !== "object" || typeof client.name !== "string" || !client.name || client.name.length > 100) return "client missing";
  if (typeof body.conversationId !== "string" || typeof body.requestId !== "string" || typeof body.step !== "number") return "ids missing";
  if (body.mode !== "propose" && body.mode !== "apply") return "mode";
  // The locale codes become a part of the system prompt
  const locale = body.locale;
  if (locale !== undefined && (!locale || typeof locale !== "object" || !isLocaleCode(locale.ui) || !isLocaleCode(locale.editing))) return "locale";
  if (body.messages.length > caps.messages) return "too many messages";
  for (const message of body.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return "bad message";
    if (!["user", "assistant", "tool"].includes(message.role)) return "bad role";
    if (message.role === "user" && (typeof message.text !== "string" || message.text.length > caps.userText)) return "user text";
    if (message.role === "tool" && JSON.stringify(message.result ?? null).length > caps.toolResultBytes + 1024) return "tool result too large";
  }
  if (body.messages[body.messages.length - 1].role === "assistant") return "must end with a user or tool message";
  return undefined;
}

function sendError(status: number, body: AIErrorBody): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function invalidRequest(message: string): Response {
  return sendError(400, { code: "INVALID_REQUEST", message });
}

/** Makes a function of the application safe to call: its error must not spoil the answer or stop the process. */
function guard<T>(name: string, hook: ((event: T) => unknown) | undefined): (event: T) => void {
  return event => {
    // The promise catches the errors of both synchronous and asynchronous functions
    new Promise(resolve => resolve(hook?.(event))).catch(error => {
      // eslint-disable-next-line no-console
      console.error(`The "${name}" function of the AI assistant failed:`, error);
    });
  };
}

function describeProviderError(err: any): string {
  if (err instanceof AIAnswerError) return "The model provider failed: " + err.message;
  // The text of other errors may quote the API key
  return typeof err?.status === "number" ? `The model provider failed: HTTP ${err.status}` : "The model provider failed.";
}

/**
 * Creates a handler of one step of the SurveyJS AI protocol. The client keeps the conversation and sends it
 * with each step, so the server doesn't store anything. The answer is a stream of server-sent events.
 */
export function createAIHandler(options: AIHandlerOptions): (req: Request) => Promise<Response> {
  if (!options.signingKey) throw new Error("signingKey is required");
  if (!options.prompts) throw new Error("prompts is required");
  const prompts = mergeAIPrompts(options.prompts);
  checkLimits(prompts);
  // The context of a request is not known until its body is parsed
  const largestRequest = Math.max(...Object.keys(prompts.contexts).map(type => prompts.contexts[type].limits.caps.requestBytes));
  const log = guard("log", options.log);
  const onUsage = guard("onUsage", options.onUsage);

  return async (req: Request) => {
    const raw = await req.text();
    if (raw.length > largestRequest) return invalidRequest("Request too large.");
    let body: AIStepRequest;
    try { body = JSON.parse(raw); } catch{ return invalidRequest("Invalid JSON."); }
    const caps = getCaps(prompts, body && typeof body === "object" ? body.contextType : undefined);
    if (raw.length > caps.requestBytes) return invalidRequest("Request too large.");
    const requestError = findRequestError(body, caps);
    if (requestError) return invalidRequest(requestError);

    let userId: string | undefined;
    if (options.auth) {
      const access = await options.auth(req, body);
      if (!access.ok) return sendError(401, { code: "AUTH_FAILED", message: "Not authorized." });
      userId = access.userId;
    }
    if (options.rateLimit) {
      const limit = await options.rateLimit({ userId, body });
      if (!limit.ok) return sendError(429, { code: "RATE_LIMITED", message: "Rate limited.", retryAfterSec: limit.retryAfterSec });
    }

    // Checks the protocol version and the context
    const { plan, error } = prepareAIStep(prompts, body);
    if (error || !plan) return sendError(400, error || { code: "INVALID_REQUEST", message: "The step cannot be prepared." });

    // The signed turns count the steps, so a client can't start the count again
    let signedSteps = 0;
    for (const message of body.messages) {
      if (message.role !== "assistant") continue;
      const requestId = verify(options.signingKey, body.conversationId, message);
      if (requestId === undefined) {
        log({ code: "HISTORY_TAMPERED" });
        return sendError(400, { code: "HISTORY_TAMPERED", message: "An assistant turn failed verification." });
      }
      if (requestId === body.requestId) signedSteps++;
    }
    const step = Math.max(body.step, signedSteps);
    if (step >= plan.limits.maxSteps) return sendError(400, { code: "STEP_LIMIT", message: "Too many steps for one request." });
    const stepsLeft = plan.limits.maxSteps - step - 1;

    const reportUsage = (usage: IAIUsage) => onUsage({
      userId, requestId: body.requestId, step, contextType: body.contextType, client: body.client.name, usage
    });

    // The client may have left while the application was checking the user: don't pay for an answer that nobody reads
    if (req.signal?.aborted) return new Response(null, { status: 499 });

    const encoder = new TextEncoder();
    const abort = new AbortController();
    let timedOut = false;
    req.signal?.addEventListener("abort", () => abort.abort());

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const timer = setTimeout(() => { timedOut = true; abort.abort(); }, options.stepTimeoutMs || DEFAULT_STEP_TIMEOUT_MS);
        const send = (type: string, data: any) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
        try {
          send("status", { phase: "thinking" });
          const result = await runAIStep(plan, body, (prompt, signal) => options.provider({ ...prompt, signal: signal || abort.signal }), {
            signal: abort.signal, onLoading: () => send("status", { phase: "loading_instructions" }), log
          });
          reportUsage(result.usage);
          if (!result.calls.length) {
            send("error", { error: { code: "LLM_INVALID_OUTPUT", message: "The model produced no valid tool call." } });
            send("done", { usage: result.usage, stepsLeft });
            return;
          }
          for (const call of result.calls) {
            send(call.name === "ask_user" || call.name === "reply" ? call.name : "tool_call", { call });
          }
          const sig = sign(options.signingKey, {
            conversationId: body.conversationId, requestId: body.requestId, step, toolCalls: result.calls, loadedInstructions: result.loaded
          });
          const message: AIStepAssistantMessage = { role: "assistant", toolCalls: result.calls, sig };
          if (result.loaded.length) message.loadedInstructions = result.loaded;
          send("assistant", { message });
          send("done", { usage: result.usage, stepsLeft });
        } catch(err: any) {
          if (err?.usage) reportUsage(err.usage);
          // Nobody reads the stream if the client is gone
          if (abort.signal.aborted && !timedOut) return;
          const code = timedOut ? "TIMEOUT" : "LLM_UNAVAILABLE";
          log({ code, status: err?.status });
          send("error", { error: { code, message: timedOut ? "The step took too long." : describeProviderError(err) } });
          send("done", { stepsLeft: 0 });
        } finally {
          clearTimeout(timer);
          try { controller.close(); } catch{ /* the client is gone */ }
        }
      },
      cancel() { abort.abort(); }
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" } });
  };
}
