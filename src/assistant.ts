import { createHash, randomBytes, timingSafeEqual } from "crypto";
import express, { NextFunction, Request as ExpressRequest, RequestHandler, Response as ExpressResponse, Router } from "express";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import type { AIErrorBody } from "survey-core/ai";
import { AiConfigurationError, readVariable } from "./ai-config";
import { AIProvider, createAIHandler } from "./assistant-handler";
import { getClientKey } from "./client-address";
import { RateLimiter } from "./rate-limiter";
import { settings } from "./settings";

const DEFAULT_STEPS_PER_MINUTE = 60;
const SWEEP_INTERVAL_MS = 60_000;
const USER_HEADER = "X-SurveyJS-AI-User";
const METHODS = "POST, OPTIONS";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function sendError(res: ExpressResponse, status: number, body: AIErrorBody | { code: string, message: string }) {
  res.status(status).json(body);
}

/** Lets pages of other sites read the answers, including errors. The steps themselves are checked later. */
function allowReading(req: ExpressRequest, res: ExpressResponse, next: NextFunction) {
  res.vary("Origin");
  if (req.headers.origin) res.set("Access-Control-Allow-Origin", req.headers.origin);
  if (req.method !== "OPTIONS") { next(); return; }
  res.set("Access-Control-Allow-Methods", METHODS);
  res.set("Access-Control-Allow-Headers", req.get("Access-Control-Request-Headers") || "Content-Type");
  res.status(204).end();
}

function isAllowedOrigin(origin: string, host: string | undefined, allowedOrigins: string[]): boolean {
  if (allowedOrigins.includes(origin.toLowerCase())) return true;
  try {
    const url = new URL(origin);
    return url.host === host || LOCAL_HOSTS.includes(url.hostname);
  } catch{
    return false;
  }
}

/**
 * Checks the site that a step comes from. Without this check, any site could use the AI provider at your expense.
 * It does not stop programs other than browsers: they can send any `Origin` header or none.
 */
function checkOrigin(): RequestHandler {
  const allowedOrigins = readVariable(process.env, "AI_ASSISTANT_ALLOWED_ORIGINS")
    .split(",").map(origin => origin.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  return (req, res, next) => {
    const origin = req.headers.origin;
    // Not `req.host`: behind a proxy it comes from X-Forwarded-Host, which a page of another site can send
    if (!origin || isAllowedOrigin(origin, req.headers.host, allowedOrigins)) { next(); return; }
    sendError(res, 403, { code: "AUTH_FAILED", message: `The site ${origin} is not allowed. Add it to AI_ASSISTANT_ALLOWED_ORIGINS` });
  };
}

function limitRate(): RequestHandler {
  const value = Number(readVariable(process.env, "AI_ASSISTANT_RATE_LIMIT"));
  const limiter = new RateLimiter(value > 0 ? value : DEFAULT_STEPS_PER_MINUTE);
  setInterval(() => limiter.sweep(), SWEEP_INTERVAL_MS).unref();
  return (req, res, next) => {
    const client = getClientKey(req.ip);
    if (limiter.allow(client)) next();
    else sendError(res, 429, { code: "RATE_LIMITED", message: "Too many requests.", retryAfterSec: limiter.retryAfterSec(client) });
  };
}

function checkToken(token: string): RequestHandler {
  // Digests have the same length, which timingSafeEqual requires
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(token);
  return (req, res, next) => {
    const match = /^Bearer +(\S+)$/i.exec(req.headers.authorization || "");
    if (match && timingSafeEqual(digest(match[1]), expected)) next();
    else sendError(res, 401, { code: "AUTH_FAILED", message: "Not authorized." });
  };
}

function toFetchRequest(req: ExpressRequest, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) headers.append(name, item);
    }
  }
  const body = typeof req.body === "string" ? req.body : "";
  return new Request("http://localhost" + req.originalUrl, { method: "POST", headers, body, signal });
}

async function sendFetchResponse(response: Response, res: ExpressResponse) {
  res.status(response.status);
  response.headers.forEach((value, name) => { res.setHeader(name, value); });
  if (!response.body) { res.end(); return; }
  try {
    await pipeline(Readable.fromWeb(<any>response.body), res);
  } catch{
    // The client is gone. The pipeline has cancelled the stream, which stops the model
  }
}

/**
 * The AI assistant of Survey Creator and the AI filter of forms.
 * Mount it at `/ai`: the client adds `/step` to the service URL.
 */
export function createAssistantRouter(): Router {
  const serviceToken = readVariable(process.env, "AI_ASSISTANT_SERVICE_TOKEN");
  let provider: AIProvider | undefined;

  const handleStep = createAIHandler({
    // The backend that has the token knows its users. Without the token, anyone could send this header
    auth: serviceToken ? async req => ({ ok: true, userId: req.headers.get(USER_HEADER) || undefined }) : undefined,
    ...settings.assistantOptions,
    prompts: settings.assistantPrompts,
    signingKey: readVariable(process.env, "AI_ASSISTANT_SIGNING_KEY") || randomBytes(32).toString("base64url"),
    provider: input => (<AIProvider>provider)(input)
  });

  const router = Router();

  router.use(allowReading);

  router.post("/step",
    ...(serviceToken ? [checkToken(serviceToken)] : [checkOrigin(), limitRate()]),
    // The handler parses the body, because the size limit depends on what is in it
    express.text({ limit: "1mb", type: () => true }),
    async (req: ExpressRequest, res: ExpressResponse) => {
      try {
        provider = provider || settings.createAssistantProvider();
      } catch(err) {
        if (!(err instanceof AiConfigurationError)) throw err;
        sendError(res, 503, { code: "LLM_UNAVAILABLE", message: err.message });
        return;
      }
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      await sendFetchResponse(await handleStep(toFetchRequest(req, abort.signal)), res);
    }
  );

  router.all("/step", (req, res) => {
    res.set("Allow", METHODS);
    sendError(res, 405, { code: "INVALID_REQUEST", message: "Use POST." });
  });

  router.use((req, res) => sendError(res, 404, { code: "INVALID_REQUEST", message: "Not found." }));

  router.use((err: any, req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
    // An error of the body parser
    if (err.status >= 400 && err.status < 500) {
      sendError(res, 400, { code: "INVALID_REQUEST", message: err.type === "entity.too.large" ? "Request too large." : err.message });
      return;
    }
    next(err);
  });

  return router;
}
