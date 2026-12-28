/**
 * Rules for locked rooms. Every client applies the same messages to the same
 * rules; the people inside then restrict who may receive their audio (see
 * LiveKitVoice.allowOnly). `from` must always be the identity LiveKit stamped
 * on the message, never something the message says about itself.
 */

/** How long someone who was let in has to walk in. */
export const PASS_MS = 60_000;
/** The entrant's own client stops using a pass this early, so peers never see it as expired. */
export const PASS_MARGIN_MS = 5_000;
/** Two locks on one room within this window count as simultaneous. */
export const LOCK_RACE_MS = 2_000;

const MAX_MEMBERS = 200;
const MAX_ID_LENGTH = 100;

export type LockMessage =
  /** "Tell me about current locks": only sent by someone who has no place in one. */
  | { t: 'sync' }
  | { t: 'lock'; roomId: string; members: string[] }
  /** `passes` maps a user id to the milliseconds left on their pass. */
  | { t: 'state'; roomId: string; by: string; members: string[]; passes: Record<string, number> }
  | { t: 'unlock'; roomId: string }
  | { t: 'knock'; roomId: string }
  | { t: 'admit'; roomId: string; userId: string }
  | { t: 'enter'; roomId: string }
  | { t: 'leave'; roomId: string };

export interface RoomLock {
  roomId: string;
  by: string;
  lockedAt: number;
  members: ReadonlySet<string>;
  /** User id to expiry (epoch ms). */
  passes: ReadonlyMap<string, number>;
}

export type Locks = ReadonlyMap<string, RoomLock>;

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;
const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_MEMBERS && v.every(isId);

export function parseLockMessage(data: Uint8Array): LockMessage | null {
  let m: Record<string, unknown> | null;
  try {
    m = JSON.parse(new TextDecoder().decode(data));
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  if (m.t === 'sync') return { t: 'sync' };
  const { roomId } = m;
  if (!isId(roomId)) return null;
  switch (m.t) {
    case 'unlock':
    case 'knock':
    case 'enter':
    case 'leave':
      return { t: m.t, roomId };
    case 'admit':
      return isId(m.userId) ? { t: 'admit', roomId, userId: m.userId } : null;
    case 'lock':
      return isIdList(m.members) ? { t: 'lock', roomId, members: m.members } : null;
    case 'state': {
      if (!isId(m.by) || !isIdList(m.members) || typeof m.passes !== 'object' || m.passes === null) return null;
      const entries = Object.entries(m.passes);
      if (entries.length > MAX_MEMBERS || !entries.every(([id, ms]) => isId(id) && Number.isFinite(ms))) return null;
      const passes = Object.fromEntries(
        entries.map(([id, ms]) => [id, Math.max(0, Math.min(PASS_MS, ms as number))]),
      );
      return { t: 'state', roomId, by: m.by, members: m.members, passes };
    }
    default:
      return null;
  }
}

function withLock(locks: Locks, lock: RoomLock): Locks {
  const next = new Map(locks);
  if (lock.members.size === 0) next.delete(lock.roomId);
  else next.set(lock.roomId, lock);
  return next;
}

function without(lock: RoomLock, userId: string): RoomLock {
  const members = new Set(lock.members);
  members.delete(userId);
  return { ...lock, members };
}

/** Returns the same `locks` reference when the message is rejected or changes nothing. */
export function applyLockMessage(
  locks: Locks,
  from: string,
  msg: LockMessage,
  { now, senderRoomId }: { now: number; senderRoomId: string | null },
): Locks {
  if (msg.t === 'knock') return locks;
  // Someone still listed who asks for state has reconnected and lost their place.
  if (msg.t === 'sync') return removeMember(locks, from);
  const { roomId } = msg;
  const lock = locks.get(roomId);

  if (msg.t === 'lock') {
    if (senderRoomId !== roomId || !msg.members.includes(from)) return locks;
    if (lock) {
      const wins = lock.members.has(from) && now - lock.lockedAt < LOCK_RACE_MS && from < lock.by;
      if (!wins) return locks;
    }
    return withLock(locks, { roomId, by: from, lockedAt: now, members: new Set(msg.members), passes: new Map() });
  }

  if (msg.t === 'state') {
    if (!msg.members.includes(from)) return locks;
    const passes = new Map(Object.entries(msg.passes).map(([id, ms]) => [id, now + ms]));
    if (!lock) {
      return withLock(locks, { roomId, by: msg.by, lockedAt: now, members: new Set(msg.members), passes });
    }
    if (!lock.members.has(from)) return locks;
    // Conflicting accounts only ever narrow the list. Someone holding a pass
    // there may simply have entered since that account was sent.
    const members = new Set([...lock.members].filter((id) => msg.members.includes(id) || passes.has(id)));
    const kept = new Map([...lock.passes].filter(([id]) => passes.has(id)));
    if (members.size === lock.members.size && kept.size === lock.passes.size) return locks;
    return withLock(locks, { ...lock, members, passes: kept });
  }

  if (!lock) return locks;

  if (msg.t === 'enter') {
    const expiry = lock.passes.get(from);
    if (expiry === undefined || expiry <= now) return locks;
    const passes = new Map(lock.passes);
    passes.delete(from);
    return withLock(locks, { ...lock, members: new Set(lock.members).add(from), passes });
  }

  if (!lock.members.has(from)) return locks;
  switch (msg.t) {
    case 'unlock': {
      const next = new Map(locks);
      next.delete(roomId);
      return next;
    }
    case 'admit':
      if (lock.members.has(msg.userId)) return locks;
      return withLock(locks, { ...lock, passes: new Map(lock.passes).set(msg.userId, now + PASS_MS) });
    case 'leave':
      return withLock(locks, without(lock, from));
  }
}

/** Drop someone from every list and pass, e.g. when they disconnect. */
export function removeMember(locks: Locks, userId: string): Locks {
  let next = locks;
  for (const lock of locks.values()) {
    if (!lock.members.has(userId) && !lock.passes.has(userId)) continue;
    const passes = new Map(lock.passes);
    passes.delete(userId);
    next = withLock(next, { ...without(lock, userId), passes });
  }
  return next;
}

export function lockOf(locks: Locks, userId: string): RoomLock | null {
  for (const lock of locks.values()) if (lock.members.has(userId)) return lock;
  return null;
}

/** Rooms this user may not enter now: not a member, and no usable pass. */
export function blockedRooms(locks: Locks, userId: string, now: number): Set<string> {
  const blocked = new Set<string>();
  for (const lock of locks.values()) {
    if (lock.members.has(userId)) continue;
    const expiry = lock.passes.get(userId);
    if (expiry === undefined || expiry - PASS_MARGIN_MS <= now) blocked.add(lock.roomId);
  }
  return blocked;
}

export function stateMessage(lock: RoomLock, now: number): LockMessage {
  const passes = Object.fromEntries(
    [...lock.passes].filter(([, expiry]) => expiry > now).map(([id, expiry]) => [id, expiry - now]),
  );
  return { t: 'state', roomId: lock.roomId, by: lock.by, members: [...lock.members], passes };
}
