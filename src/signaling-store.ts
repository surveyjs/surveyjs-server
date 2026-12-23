import { randomBytes, timingSafeEqual } from "crypto";

export interface ISignalingLimits {
  /** Requests per minute from one client address. */
  requestsPerMinute: number;
  /** Rooms that one client address can keep at the same time. */
  roomsPerIp: number;
  /** Offers that wait for the host in one room. */
  offersPerRoom: number;
  blobMaxBytes: number;
  /** Unread offers and answers are dropped after this time. */
  signalTtlMs: number;
  /** A room is deleted when its host has not polled for offers for this time. */
  roomTtlMs: number;
  /** Rooms of all clients. */
  maxRooms: number;
  /** The total size of the unread offers and answers in all rooms. */
  maxStoredBytes: number;
}

export const DEFAULT_SIGNALING_LIMITS: ISignalingLimits = {
  requestsPerMinute: 120,
  roomsPerIp: 20,
  offersPerRoom: 50,
  blobMaxBytes: 16 * 1024,
  signalTtlMs: 60_000,
  roomTtlMs: 5 * 60_000,
  maxRooms: 10_000,
  maxStoredBytes: 64 * 1024 * 1024
};

/** An HTTP status and an optional JSON body. */
export interface ISignalingResult {
  status: number;
  body?: any;
}

interface ISignal {
  clientId: string;
  blob: string;
  bytes: number;
  at: number;
}

interface IRoom {
  hostToken: Buffer;
  ip: string;
  lastHostSeen: number;
  offers: ISignal[];
  answers: Map<string, ISignal>;
}

const NO_CONTENT: ISignalingResult = { status: 204 };
const BAD_REQUEST: ISignalingResult = { status: 400, body: { error: "invalid id or blob" } };
const FORBIDDEN: ISignalingResult = { status: 403, body: { error: "invalid host token" } };
const NOT_FOUND: ISignalingResult = { status: 404, body: { error: "room not found" } };
const ROOM_EXISTS: ISignalingResult = { status: 409, body: { error: "room already exists" } };
const TOO_LARGE: ISignalingResult = { status: 413, body: { error: "blob too large" } };
const TOO_MANY: ISignalingResult = { status: 429, body: { error: "too many requests" } };

function isId(value: any): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/**
 * A mailbox where a guest and the browser that hosts a peer-to-peer session swap their WebRTC
 * session descriptions before they connect directly.
 *
 * The descriptions are opaque: browsers encrypt them with a secret from the invite link.
 * Rooms are kept in memory.
 */
export class SignalingStore {
  private rooms = new Map<string, IRoom>();
  private totalBytes = 0;

  constructor(private limits: ISignalingLimits = DEFAULT_SIGNALING_LIMITS, private now: () => number = () => Date.now()) { }

  public get roomCount(): number {
    return this.rooms.size;
  }

  /** The size of the unread offers and answers in all rooms. */
  public get storedBytes(): number {
    return this.totalBytes;
  }

  public createRoom(roomId: any, ip: string): ISignalingResult {
    if (!isId(roomId)) return BAD_REQUEST;
    if (this.findRoom(roomId)) return ROOM_EXISTS;
    let owned = 0;
    for (const room of this.rooms.values()) {
      if (room.ip === ip && !this.isExpired(room)) owned++;
    }
    if (owned >= this.limits.roomsPerIp) return TOO_MANY;
    // The id may belong to an expired room
    this.deleteRoom(roomId);
    if (this.rooms.size >= this.limits.maxRooms) { this.sweep(); }
    if (this.rooms.size >= this.limits.maxRooms) return TOO_MANY;
    const hostToken = randomBytes(32);
    this.rooms.set(roomId, { hostToken, ip, lastHostSeen: this.now(), offers: [], answers: new Map() });
    return { status: 201, body: { hostToken: hostToken.toString("base64url") } };
  }

  public closeRoom(roomId: string, hostToken: string): ISignalingResult {
    return this.asHost(roomId, hostToken, () => {
      this.deleteRoom(roomId);
      return NO_CONTENT;
    });
  }

  public postOffer(roomId: string, clientId: any, blob: any): ISignalingResult {
    const room = this.findRoom(roomId);
    if (!room) return NOT_FOUND;
    const invalid = this.checkSignal(clientId, blob);
    if (invalid) return invalid;
    this.dropStaleSignals(room);
    if (room.offers.length >= this.limits.offersPerRoom) return TOO_MANY;
    const offer = this.createSignal(clientId, blob);
    if (!offer) return TOO_MANY;
    room.offers.push(offer);
    return NO_CONTENT;
  }

  /** Hands over the waiting offers. The host polls for them, which also keeps the room alive. */
  public getOffers(roomId: string, hostToken: string): ISignalingResult {
    return this.asHost(roomId, hostToken, room => {
      room.lastHostSeen = this.now();
      this.dropStaleSignals(room);
      const offers = room.offers.map(({ clientId, blob }) => ({ clientId, blob }));
      this.keepOffers(room, () => false);
      return { status: 200, body: offers };
    });
  }

  public putAnswer(roomId: string, hostToken: string, clientId: any, blob: any): ISignalingResult {
    return this.asHost(roomId, hostToken, room => {
      const invalid = this.checkSignal(clientId, blob);
      if (invalid) return invalid;
      // A new answer replaces the previous one
      this.deleteAnswer(room, clientId);
      const answer = this.createSignal(clientId, blob);
      if (!answer) return TOO_MANY;
      room.answers.set(clientId, answer);
      return NO_CONTENT;
    });
  }

  /** Returns status 204 while there is no answer yet. */
  public getAnswer(roomId: string, clientId: string): ISignalingResult {
    const room = this.findRoom(roomId);
    if (!room) return NOT_FOUND;
    this.dropStaleSignals(room);
    const answer = room.answers.get(clientId);
    if (!answer) return NO_CONTENT;
    this.deleteAnswer(room, clientId);
    return { status: 200, body: { blob: answer.blob } };
  }

  /** Forgets the expired rooms, offers and answers. Call it periodically. */
  public sweep(): void {
    for (const [id, room] of this.rooms) {
      if (this.isExpired(room)) {
        this.deleteRoom(id);
      } else {
        this.dropStaleSignals(room);
      }
    }
  }

  private asHost(roomId: string, hostToken: string, action: (room: IRoom) => ISignalingResult): ISignalingResult {
    const room = this.findRoom(roomId);
    if (!room) return NOT_FOUND;
    const token = Buffer.from(hostToken, "base64url");
    if (token.length !== room.hostToken.length || !timingSafeEqual(token, room.hostToken)) return FORBIDDEN;
    return action(room);
  }

  private checkSignal(clientId: any, blob: any): ISignalingResult | undefined {
    if (!isId(clientId) || typeof blob !== "string") return BAD_REQUEST;
    return Buffer.byteLength(blob) > this.limits.blobMaxBytes ? TOO_LARGE : undefined;
  }

  private findRoom(roomId: string): IRoom | undefined {
    const room = this.rooms.get(roomId);
    return room && !this.isExpired(room) ? room : undefined;
  }

  private isExpired(room: IRoom): boolean {
    return this.now() - room.lastHostSeen > this.limits.roomTtlMs;
  }

  /** Returns undefined if the signal doesn't fit into the memory allowed for all rooms. */
  private createSignal(clientId: string, blob: string): ISignal | undefined {
    const bytes = Buffer.byteLength(blob);
    if (this.totalBytes + bytes > this.limits.maxStoredBytes) { this.sweep(); }
    if (this.totalBytes + bytes > this.limits.maxStoredBytes) return undefined;
    this.totalBytes += bytes;
    return { clientId, blob, bytes, at: this.now() };
  }

  private deleteRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.keepOffers(room, () => false);
    for (const clientId of room.answers.keys()) { this.deleteAnswer(room, clientId); }
    this.rooms.delete(roomId);
  }

  private keepOffers(room: IRoom, isKept: (offer: ISignal) => boolean): void {
    const kept = room.offers.filter(isKept);
    for (const offer of room.offers) {
      if (!kept.includes(offer)) { this.totalBytes -= offer.bytes; }
    }
    room.offers = kept;
  }

  private deleteAnswer(room: IRoom, clientId: string): void {
    this.totalBytes -= room.answers.get(clientId)?.bytes || 0;
    room.answers.delete(clientId);
  }

  private dropStaleSignals(room: IRoom): void {
    const oldest = this.now() - this.limits.signalTtlMs;
    this.keepOffers(room, offer => offer.at >= oldest);
    for (const [clientId, answer] of room.answers) {
      if (answer.at < oldest) { this.deleteAnswer(room, clientId); }
    }
  }
}
