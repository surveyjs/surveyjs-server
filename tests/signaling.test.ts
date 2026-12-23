import { describe, test, expect, beforeAll, afterAll, afterEach } from "vitest";
import { settings } from "../src/settings";
import { DEFAULT_SIGNALING_LIMITS } from "../src/signaling-store";
import { ITestServer, startServer } from "./test-server";

let server: ITestServer;

beforeAll(async () => { server = await startServer(); });
afterAll(() => server.close());

interface IRequestOptions {
  body?: any;
  token?: string;
  headers?: { [name: string]: string };
  url?: string;
}

async function send(method: string, path: string, options: IRequestOptions = {}) {
  const headers: { [name: string]: string } = { ...options.headers };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.token) headers["Authorization"] = "Bearer " + options.token;
  const body = options.body === undefined || typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  const res = await fetch((options.url || server.url) + "/signal" + path, { method, headers, body });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : undefined };
}

async function createRoom(roomId: string): Promise<string> {
  const res = await send("POST", "/rooms", { body: { roomId } });
  expect(res.status).toBe(201);
  return res.body.hostToken;
}

describe("/signal", () => {
  test("a guest and a host swap their descriptions, then the host closes the room", async () => {
    const token = await createRoom("swap");

    expect((await send("POST", "/rooms/swap/offers", { body: { clientId: "c1", blob: "OFFER" } })).status).toBe(204);
    expect((await send("GET", "/rooms/swap/answers/c1")).status).toBe(204);

    const offers = await send("GET", "/rooms/swap/offers", { token });
    expect(offers.status).toBe(200);
    expect(offers.body).toEqual([{ clientId: "c1", blob: "OFFER" }]);
    expect((await send("GET", "/rooms/swap/offers", { token })).body).toEqual([]);

    expect((await send("PUT", "/rooms/swap/answers/c1", { token, body: { blob: "ANSWER" } })).status).toBe(204);
    const answer = await send("GET", "/rooms/swap/answers/c1");
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ blob: "ANSWER" });

    const closed = await send("DELETE", "/rooms/swap", { token });
    expect(closed.status).toBe(204);
    expect(closed.text).toBe("");
    expect((await send("GET", "/rooms/swap/answers/c1")).status).toBe(404);
  });

  test("a room id that is taken returns 409", async () => {
    await createRoom("taken");
    expect((await send("POST", "/rooms", { body: { roomId: "taken" } })).status).toBe(409);
  });

  test("the host's requests need the host token", async () => {
    await createRoom("guarded");
    expect((await send("GET", "/rooms/guarded/offers")).status).toBe(403);
    expect((await send("GET", "/rooms/guarded/offers", { token: "wrong" })).status).toBe(403);
    expect((await send("PUT", "/rooms/guarded/answers/c1", { token: "wrong", body: { blob: "X" } })).status).toBe(403);
    expect((await send("DELETE", "/rooms/guarded", { token: "wrong" })).status).toBe(403);
  });

  test("an unknown room or path returns 404", async () => {
    expect((await send("POST", "/rooms/unknown/offers", { body: { clientId: "c1", blob: "X" } })).status).toBe(404);
    expect((await send("GET", "/unknown")).body).toEqual({ error: "not found" });
  });

  test.each([
    ["GET", "/rooms"], ["GET", "/rooms/r1"], ["PUT", "/rooms/r1/offers"], ["DELETE", "/rooms/r1/answers/c1"]
  ])("%s %s returns 405", async (method, path) => {
    expect((await send(method, path)).status).toBe(405);
  });

  test("an invalid body returns 400", async () => {
    expect((await send("POST", "/rooms", { body: { roomId: "bad id!" } })).status).toBe(400);
    expect((await send("POST", "/rooms")).status).toBe(400);
    expect((await send("POST", "/rooms", { body: "{ not json" })).status).toBe(400);
  });

  test("a large blob and a large body return 413", async () => {
    await createRoom("large");
    const offer = (length: number) => send("POST", "/rooms/large/offers", { body: { clientId: "c1", blob: "x".repeat(length) } });
    expect((await offer(DEFAULT_SIGNALING_LIMITS.blobMaxBytes)).status).toBe(204);
    expect((await offer(DEFAULT_SIGNALING_LIMITS.blobMaxBytes + 1)).status).toBe(413);
    const body = await offer(40 * 1024);
    expect(body.status).toBe(413);
    expect(body.body.error).toBe("PAYLOAD_TOO_LARGE");
  });

  test("responses are not cached: reading an offer or an answer removes it", async () => {
    const token = await createRoom("cache");
    const res = await send("GET", "/rooms/cache/offers", { token });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("/signal: requests from other origins", () => {
  test("a preflight request allows the methods and headers of the client", async () => {
    const res = await send("OPTIONS", "/rooms/r1/answers/c1", {
      headers: { "Origin": "https://example.com", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type" }
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, PUT, DELETE, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type, Authorization");
  });

  test("errors can be read too: without the header a browser reports a network failure instead of the status", async () => {
    const errors = [
      await send("GET", "/rooms/unknown/answers/c1"),
      await send("POST", "/rooms", { body: "{ not json" }),
      await send("POST", "/rooms", { body: { roomId: "x".repeat(40 * 1024) } })
    ];
    expect(errors.map(res => res.status)).toEqual([404, 400, 413]);
    expect(errors.map(res => res.headers.get("access-control-allow-origin"))).toEqual(["*", "*", "*"]);
  });

  test("other endpoints don't allow other origins", async () => {
    const res = await fetch(server.url + "/schema", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("/signal: limits", () => {
  let limited: ITestServer | undefined;

  async function startLimited(limits: Partial<typeof DEFAULT_SIGNALING_LIMITS>): Promise<string> {
    settings.signalingLimits = { ...DEFAULT_SIGNALING_LIMITS, ...limits };
    limited = await startServer();
    return limited.url;
  }

  afterEach(async () => {
    settings.signalingLimits = DEFAULT_SIGNALING_LIMITS;
    delete process.env.TRUST_PROXY;
    if (limited) await limited.close();
    limited = undefined;
  });

  test("settings.signalingLimits: requests above the limit return 429", async () => {
    const url = await startLimited({ requestsPerMinute: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await send("GET", "/rooms/r1/answers/c1", { url })).status);
    expect(statuses).toEqual([404, 404, 429]);
  });

  test("a client cannot get around the limit with X-Forwarded-For", async () => {
    const url = await startLimited({ requestsPerMinute: 1 });
    const from = (ip: string) => send("GET", "/rooms/r1/answers/c1", { url, headers: { "X-Forwarded-For": ip } });
    expect((await from("10.0.0.1")).status).toBe(404);
    expect((await from("10.0.0.2")).status).toBe(429);
  });

  test("TRUST_PROXY=1: the limit uses the address added by the proxy, not the one sent by the client", async () => {
    process.env.TRUST_PROXY = "1";
    const url = await startLimited({ requestsPerMinute: 1 });
    const from = (header: string) => send("GET", "/rooms/r1/answers/c1", { url, headers: { "X-Forwarded-For": header } });
    expect((await from("10.0.0.1")).status).toBe(404);
    expect((await from("10.0.0.2")).status).toBe(404);
    expect((await from("6.6.6.6, 10.0.0.2")).status).toBe(429);
  });

  test("the addresses of one IPv6 network share the limit of requests", async () => {
    process.env.TRUST_PROXY = "1";
    const url = await startLimited({ requestsPerMinute: 1 });
    const from = (ip: string) => send("GET", "/rooms/r1/answers/c1", { url, headers: { "X-Forwarded-For": ip } });
    expect((await from("2001:db8:1:2::1")).status).toBe(404);
    expect((await from("2001:db8:1:2::2")).status).toBe(429);
    expect((await from("2001:db8:1:3::1")).status).toBe(404);
  });

  test("the addresses of one IPv6 network share the limit of rooms", async () => {
    process.env.TRUST_PROXY = "1";
    const url = await startLimited({ roomsPerIp: 1 });
    const create = (roomId: string, ip: string) =>
      send("POST", "/rooms", { url, body: { roomId }, headers: { "X-Forwarded-For": ip } });
    expect((await create("r1", "2001:db8:1:2::1")).status).toBe(201);
    expect((await create("r2", "2001:db8:1:2::2")).status).toBe(429);
    expect((await create("r2", "2001:db8:1:3::1")).status).toBe(201);
  });
});

describe("GET /health", () => {
  test("returns 200", async () => {
    const res = await fetch(server.url + "/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
