import express, { Request, Response, Router } from "express";
import { getClientKey } from "./client-address";
import { RateLimiter } from "./rate-limiter";
import { settings } from "./settings";
import { ISignalingResult, SignalingStore } from "./signaling-store";

const SWEEP_INTERVAL_MS = 60_000;

function send(res: Response, result: ISignalingResult) {
  res.status(result.status);
  if (result.body === undefined) res.end();
  else res.json(result.body);
}

function hostToken(req: Request): string {
  const match = /^Bearer +(\S+)$/i.exec(req.headers.authorization || "");
  return match ? match[1] : "";
}

function methodNotAllowed(req: Request, res: Response) {
  send(res, { status: 405, body: { error: "method not allowed" } });
}

/**
 * The signaling service of peer-to-peer collaboration sessions in Survey Creator.
 * Mount it at `/signal`: the client adds `/signal/rooms` to the service URL.
 */
export function createSignalingRouter(): Router {
  const store = new SignalingStore(settings.signalingLimits);
  const limiter = new RateLimiter(settings.signalingLimits.requestsPerMinute);
  setInterval(() => { store.sweep(); limiter.sweep(); }, SWEEP_INTERVAL_MS).unref();

  const router = Router();

  // Browsers call the service from the pages of other sites. The headers go first, so a page can read errors as well
  router.use((req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    // Reading an offer or an answer removes it, so a response must not be repeated from a cache
    res.set("Cache-Control", "no-store");
    if (req.method !== "OPTIONS") { next(); return; }
    res.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.status(204).end();
  });

  router.use((req, res, next) => {
    if (limiter.allow(getClientKey(req.ip))) next();
    else send(res, { status: 429, body: { error: "too many requests" } });
  });

  // A body is an id and a blob, whose size is limited by the store
  router.use(express.json({ limit: "32kb", type: () => true }));

  router.route("/rooms")
    .post((req, res) => send(res, store.createRoom(req.body?.roomId, getClientKey(req.ip))))
    .all(methodNotAllowed);

  router.route("/rooms/:roomId")
    .delete((req, res) => send(res, store.closeRoom(req.params.roomId, hostToken(req))))
    .all(methodNotAllowed);

  router.route("/rooms/:roomId/offers")
    .get((req, res) => send(res, store.getOffers(req.params.roomId, hostToken(req))))
    .post((req, res) => send(res, store.postOffer(req.params.roomId, req.body?.clientId, req.body?.blob)))
    .all(methodNotAllowed);

  router.route("/rooms/:roomId/answers/:clientId")
    .get((req, res) => send(res, store.getAnswer(req.params.roomId, req.params.clientId)))
    .put((req, res) => send(res, store.putAnswer(req.params.roomId, hostToken(req), req.params.clientId, req.body?.blob)))
    .all(methodNotAllowed);

  router.use((req, res) => send(res, { status: 404, body: { error: "not found" } }));

  return router;
}
