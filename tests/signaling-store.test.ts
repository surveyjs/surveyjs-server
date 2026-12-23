import { describe, test, expect } from "vitest";
import { DEFAULT_SIGNALING_LIMITS, ISignalingResult, SignalingStore } from "../src/signaling-store";

function storeAt(limits = DEFAULT_SIGNALING_LIMITS) {
  const clock = { now: 1_000_000 };
  return { store: new SignalingStore(limits, () => clock.now), clock };
}

function hostToken(result: ISignalingResult): string {
  expect(result.status).toBe(201);
  return result.body.hostToken;
}

describe("SignalingStore", () => {
  test("the default limits are those of the reference server and two limits of the whole service", () => {
    expect(DEFAULT_SIGNALING_LIMITS).toEqual({
      requestsPerMinute: 120, roomsPerIp: 20, offersPerRoom: 50, blobMaxBytes: 16 * 1024,
      signalTtlMs: 60_000, roomTtlMs: 5 * 60_000, maxRooms: 10_000, maxStoredBytes: 64 * 1024 * 1024
    });
  });

  test("a room gets a 256-bit host token; its id cannot be taken twice", () => {
    const { store } = storeAt();
    expect(hostToken(store.createRoom("r1", "ip1"))).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.createRoom("r1", "ip2").status).toBe(409);
  });

  test.each([["bad id!"], [""], ["x".repeat(65)], [42], [undefined]])("room id %j is refused", (id) => {
    expect(storeAt().store.createRoom(id, "ip1").status).toBe(400);
  });

  test("offers go to the host once; answers go to their guest once", () => {
    const { store } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    expect(store.postOffer("r1", "c1", "OFFER1").status).toBe(204);
    expect(store.postOffer("r1", "c2", "OFFER2").status).toBe(204);
    expect(store.getOffers("r1", token)).toEqual({
      status: 200, body: [{ clientId: "c1", blob: "OFFER1" }, { clientId: "c2", blob: "OFFER2" }]
    });
    expect(store.getOffers("r1", token)).toEqual({ status: 200, body: [] });

    expect(store.getAnswer("r1", "c1").status).toBe(204);
    expect(store.putAnswer("r1", token, "c1", "ANSWER1").status).toBe(204);
    expect(store.getAnswer("r1", "c1")).toEqual({ status: 200, body: { blob: "ANSWER1" } });
    expect(store.getAnswer("r1", "c1").status).toBe(204);
  });

  test("only the host token reads offers, puts answers and closes the room", () => {
    const { store } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    const wrong = (token.startsWith("A") ? "B" : "A") + token.slice(1);
    expect(store.getOffers("r1", wrong).status).toBe(403);
    expect(store.getOffers("r1", "").status).toBe(403);
    expect(store.putAnswer("r1", wrong, "c1", "X").status).toBe(403);
    expect(store.closeRoom("r1", wrong).status).toBe(403);
    expect(store.closeRoom("r1", token).status).toBe(204);
    expect(store.postOffer("r1", "c1", "OFFER").status).toBe(404);
    expect(store.getAnswer("r1", "c1").status).toBe(404);
  });

  test("large blobs, invalid ids and non-string blobs are refused", () => {
    const { store } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    const big = "x".repeat(DEFAULT_SIGNALING_LIMITS.blobMaxBytes + 1);
    expect(store.postOffer("r1", "c1", big).status).toBe(413);
    expect(store.putAnswer("r1", token, "c1", big).status).toBe(413);
    expect(store.postOffer("r1", "c 1", "OFFER").status).toBe(400);
    expect(store.postOffer("r1", "c1", 42).status).toBe(400);
  });

  test("a room holds at most offersPerRoom waiting offers", () => {
    const { store } = storeAt({ ...DEFAULT_SIGNALING_LIMITS, offersPerRoom: 2 });
    const token = hostToken(store.createRoom("r1", "ip1"));
    expect(store.postOffer("r1", "c1", "A").status).toBe(204);
    expect(store.postOffer("r1", "c2", "B").status).toBe(204);
    expect(store.postOffer("r1", "c3", "C").status).toBe(429);
    store.getOffers("r1", token);
    expect(store.postOffer("r1", "c3", "C").status).toBe(204);
  });

  test("one address keeps at most roomsPerIp rooms", () => {
    const { store } = storeAt({ ...DEFAULT_SIGNALING_LIMITS, roomsPerIp: 2 });
    const token = hostToken(store.createRoom("r1", "ip1"));
    hostToken(store.createRoom("r2", "ip1"));
    expect(store.createRoom("r3", "ip1").status).toBe(429);
    expect(store.createRoom("r3", "ip2").status).toBe(201);
    store.closeRoom("r1", token);
    expect(store.createRoom("r4", "ip1").status).toBe(201);
  });

  test("unread offers and answers expire", () => {
    const { store, clock } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    store.postOffer("r1", "c1", "OFFER");
    store.putAnswer("r1", token, "c2", "ANSWER");
    clock.now += DEFAULT_SIGNALING_LIMITS.signalTtlMs + 1;
    expect(store.getOffers("r1", token)).toEqual({ status: 200, body: [] });
    expect(store.getAnswer("r1", "c2").status).toBe(204);
  });

  test("a room whose host stops polling expires; polling keeps it", () => {
    const { store, clock } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    hostToken(store.createRoom("r2", "ip1"));
    clock.now += DEFAULT_SIGNALING_LIMITS.roomTtlMs - 1000;
    store.getOffers("r1", token);
    clock.now += 2000;
    expect(store.getOffers("r1", token).status).toBe(200);
    expect(store.postOffer("r2", "c1", "OFFER").status).toBe(404);
    // The id of an expired room is free again
    expect(store.createRoom("r2", "ip3").status).toBe(201);
  });

  test("sweep forgets expired rooms", () => {
    const { store, clock } = storeAt();
    hostToken(store.createRoom("r1", "ip1"));
    expect(store.roomCount).toBe(1);
    clock.now += DEFAULT_SIGNALING_LIMITS.roomTtlMs + 1;
    store.sweep();
    expect(store.roomCount).toBe(0);
  });

  test("an unread answer expires even if the host does not poll", () => {
    const { store, clock } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    store.putAnswer("r1", token, "c1", "ANSWER");
    clock.now += DEFAULT_SIGNALING_LIMITS.signalTtlMs + 1;
    expect(store.getAnswer("r1", "c1").status).toBe(204);
  });

  test("expired offers don't take the places of new ones", () => {
    const { store, clock } = storeAt({ ...DEFAULT_SIGNALING_LIMITS, offersPerRoom: 1 });
    hostToken(store.createRoom("r1", "ip1"));
    store.postOffer("r1", "c1", "A");
    clock.now += DEFAULT_SIGNALING_LIMITS.signalTtlMs + 1;
    expect(store.postOffer("r1", "c2", "B").status).toBe(204);
  });

  test("an expired room does not count as a room of its address", () => {
    const { store, clock } = storeAt({ ...DEFAULT_SIGNALING_LIMITS, roomsPerIp: 1 });
    hostToken(store.createRoom("r1", "ip1"));
    clock.now += DEFAULT_SIGNALING_LIMITS.roomTtlMs + 1;
    expect(store.createRoom("r2", "ip1").status).toBe(201);
  });

  test("the service keeps at most maxRooms rooms of all addresses; expired rooms make place", () => {
    const { store, clock } = storeAt({ ...DEFAULT_SIGNALING_LIMITS, maxRooms: 2 });
    hostToken(store.createRoom("r1", "ip1"));
    hostToken(store.createRoom("r2", "ip2"));
    expect(store.createRoom("r3", "ip3").status).toBe(429);
    clock.now += DEFAULT_SIGNALING_LIMITS.roomTtlMs + 1;
    expect(store.createRoom("r3", "ip3").status).toBe(201);
  });

  test("the service keeps at most maxStoredBytes of all rooms; expired signals make place", () => {
    const { store, clock } = storeAt({ ...DEFAULT_SIGNALING_LIMITS, maxStoredBytes: 10 });
    hostToken(store.createRoom("r1", "ip1"));
    const token = hostToken(store.createRoom("r2", "ip2"));
    expect(store.postOffer("r1", "c1", "123456").status).toBe(204);
    expect(store.postOffer("r2", "c1", "12345").status).toBe(429);
    expect(store.putAnswer("r2", token, "c1", "12345").status).toBe(429);
    expect(store.postOffer("r2", "c1", "1234").status).toBe(204);
    clock.now += DEFAULT_SIGNALING_LIMITS.signalTtlMs + 1;
    expect(store.putAnswer("r2", token, "c1", "1234567890").status).toBe(204);
  });

  test("sweep drops the expired signals of a room that is still open", () => {
    const { store, clock } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    store.postOffer("r1", "c1", "OFFER");
    store.putAnswer("r1", token, "c2", "ANSWER");
    expect(store.storedBytes).toBe(11);
    clock.now += DEFAULT_SIGNALING_LIMITS.signalTtlMs + 1;
    store.sweep();
    expect([store.roomCount, store.storedBytes]).toEqual([1, 0]);
  });

  test("a signal stops counting however it goes away", () => {
    const { store, clock } = storeAt();
    const token = hostToken(store.createRoom("r1", "ip1"));
    store.postOffer("r1", "c1", "OFFER");
    store.getOffers("r1", token);
    expect(store.storedBytes, "a taken offer").toBe(0);
    store.putAnswer("r1", token, "c1", "ANSWER");
    store.putAnswer("r1", token, "c1", "ANSWER2");
    expect(store.storedBytes, "a replaced answer").toBe(7);
    store.getAnswer("r1", "c1");
    expect(store.storedBytes, "a taken answer").toBe(0);
    store.postOffer("r1", "c1", "OFFER");
    store.putAnswer("r1", token, "c1", "ANSWER");
    store.closeRoom("r1", token);
    expect(store.storedBytes, "a closed room").toBe(0);
    hostToken(store.createRoom("r1", "ip1"));
    store.postOffer("r1", "c1", "OFFER");
    clock.now += DEFAULT_SIGNALING_LIMITS.roomTtlMs + 1;
    hostToken(store.createRoom("r1", "ip1"));
    expect(store.storedBytes, "an expired room whose id is taken again").toBe(0);
  });
});
