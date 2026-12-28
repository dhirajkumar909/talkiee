# Wave and Locked Rooms Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let people wave at each other, and let people in a meeting room lock it so that outsiders can neither enter nor receive its audio or screen shares.

**Architecture:** Waves use the existing Supabase `signal` broadcast. Lock messages use LiveKit data messages, whose sender identity comes from the server-issued token. Every client runs the same pure lock rules; each person inside then restricts who may receive their tracks with LiveKit subscription permissions.

**Tech Stack:** React 18, TypeScript, Vite, Supabase Realtime, livekit-client 2.23.0, sonner, lucide-react.

**Spec:** `docs/superpowers/specs/2026-12-29-wave-and-locked-rooms-design.md`

## Global Constraints

- No new dependencies, database migration or Edge Function change.
- The UI must never show "locked" when audio protection is not active.
- For a locked room, accept unlock and admit messages only from identities on its list. Take the sender from LiveKit, never from the message body.
- A position alone never adds anyone to a locked room's list.
- Limits: wave shown once per sender per 5 s; knock once per person per 10 s; pass lasts 60 s.
- Copy: `<name> is in Do Not Disturb`, `<room> is locked`, `<name> is knocking`, `Let in`, `Go to them`, `Chat is visible to the whole office`.
- Meeting rooms and phone booths lock. Lounges do not.

## Review Focus

1. The spawn point is inside the room being locked: new arrivals would appear inside. Expect the lock button to be disabled with a reason (Task 3 test, Task 5 UI).
2. Someone joins the office while a room is locked and walks at it before hearing about the lock: expect them to be moved to spawn when the state arrives (Task 5).
3. A person stands touching the room's edge when it locks: expect them to walk away freely, not get stuck (Task 3 test).
4. An outsider sends a newcomer a false member list, hoping to be let into the audio later: expect conflicting lists to be narrowed, never widened (Task 2 test).
5. LiveKit drops and fully reconnects while someone is inside: expect them outside, needing a new knock, with their audio never opened while still in the room (Task 5).

## Files

| File | Responsibility |
|---|---|
| `client/src/office/roomLock.ts` (new) | Pure lock rules and message parsing |
| `client/scripts/roomLock.check.ts` (new) | Assert-based checks; outside `src` so `tsc -b` ignores it |
| `client/src/components/RoomLockBar.tsx` (new) | Lock, unlock and knock controls over the canvas |
| `client/src/office/voice-livekit.ts` | Send and receive lock messages, apply permissions |
| `client/src/office/layout.ts` | Blocked rooms in movement and pathfinding |
| `client/src/office/render.ts` | Padlock marker on locked rooms |
| `client/src/office/sfx.ts`, `client/src/lib/notifications.ts` | Chime, wave and knock notifications |
| `client/src/pages/OfficeRoom.tsx` | Wiring |
| `README.md` | Feature list |

---

### Task 1: Prove LiveKit enforces the permission (gate)

**Files:** Create temporarily: `client/spike.html`. Do not commit it.

**Needs:** two accounts that are members of one office, signed in to two separate browser profiles.

- [ ] **Step 1: Build the page.** It imports `getLivekitToken` from `/src/lib/api.ts` and `Room` from `livekit-client`, reads the office id from `?office=`, and connects with `autoSubscribe: false`. Buttons:
  - Publish: publish an oscillator `MediaStreamTrack` as microphone audio, so no real mic is needed.
  - Allow nobody: `setTrackSubscriptionPermissions(false, [])`.
  - Allow peer: `setTrackSubscriptionPermissions(false, [{ participantIdentity, allowAll: true }])`.
  - Force subscribe: `setSubscribed(true)` on every remote publication.

  Every second, print `bytesReceived` from the remote track's `getRTCStatsReport()`, or `no track`.
- [ ] **Step 2: Check refusal.** Run `npm run dev`. A publishes, then allows nobody. B forces a subscribe. Expected: B prints `no track` for 15 s.
- [ ] **Step 3: Check cut-off.** A allows B; B subscribes and bytes grow. A allows nobody. Expected: B's bytes stop growing within 2 s, and forcing a subscribe again does not restart them.
- [ ] **Step 4: Check re-admission.** A allows B again. Expected: bytes grow after B subscribes.
- [ ] **Step 5: Delete `client/spike.html` and report the three results.** If Step 2 or 3 fails, STOP. Do not continue to Task 2; return to the spec's approach 2 with the user.

---

### Task 2: Lock rules

**Files:** Create `client/src/office/roomLock.ts`, `client/scripts/roomLock.check.ts`

**Interfaces — Produces:**

```ts
export const PASS_MS = 60_000;
/** The entrant's own client stops using a pass this early, so peers never see it as expired. */
export const PASS_MARGIN_MS = 5_000;
export const LOCK_RACE_MS = 2_000;

export type LockMessage =
  | { t: 'sync' }                                        // "tell me about current locks"
  | { t: 'lock'; roomId: string; members: string[] }
  | { t: 'state'; roomId: string; by: string; members: string[]; passes: Record<string, number> } // ms remaining
  | { t: 'unlock'; roomId: string }
  | { t: 'knock'; roomId: string }
  | { t: 'admit'; roomId: string; userId: string }
  | { t: 'enter'; roomId: string }
  | { t: 'leave'; roomId: string };

export interface RoomLock {
  roomId: string; by: string; lockedAt: number;
  members: ReadonlySet<string>; passes: ReadonlyMap<string, number>; // userId -> expiry, epoch ms
}
export type Locks = ReadonlyMap<string, RoomLock>;

export function parseLockMessage(data: Uint8Array): LockMessage | null;
/** Returns the same `locks` reference when the message is rejected or changes nothing. */
export function applyLockMessage(locks: Locks, from: string, msg: LockMessage,
  ctx: { now: number; senderRoomId: string | null }): Locks;
export function removeMember(locks: Locks, userId: string): Locks;
export function lockOf(locks: Locks, userId: string): RoomLock | null;
/** Rooms this user may not enter now: not a member and no usable pass (margin applied). */
export function blockedRooms(locks: Locks, userId: string, now: number): Set<string>;
export function stateMessage(lock: RoomLock, now: number): LockMessage;
```

**Rules for `applyLockMessage`:**

| Message | Accepted when | Effect |
|---|---|---|
| `lock` | `senderRoomId === roomId`, sender in `members`, room not locked | Create lock |
| `lock`, already locked | Also: sender in existing members, `now - lockedAt < LOCK_RACE_MS`, sender id lower than `by` | Replace lock |
| `state`, unknown room | Sender in the message's `members` | Create lock |
| `state`, known room | Sender in the message's `members` | Keep only members and passes in both; never add |
| `unlock` | Sender is a member | Delete lock |
| `admit` | Sender is a member | Set pass to `now + PASS_MS` |
| `enter` | Sender has a pass with expiry after `now` | Consume pass, add member |
| `leave` | Sender is a member | Remove member |
| `sync`, `knock` | Never changes state | Same reference |

A lock with no members is deleted, by any route including `removeMember`. `parseLockMessage` returns `null` for invalid JSON, an unknown `t`, wrong field types, more than 200 members, or strings over 100 characters. It clamps pass times to 0..`PASS_MS`.

- [ ] **Step 1: Write the checks** with `node:assert/strict`, one named block per line:
  - `a member can lock, and an outsider is blocked`: `blockedRooms(l, 'x', 0)` has `r1`; for `'a'` it does not.
  - `lock from outside the room is rejected`: `senderRoomId: null` returns the same reference.
  - `forged admit and unlock from an outsider are rejected`: same reference for both.
  - `admit, enter, leave`: after admit, `x` is not blocked but `lockOf(l, 'x')` is `null`; after enter it is `r1`; after leave `x` is blocked again.
  - `enter without a pass is rejected`, and `enter with a pass 60_001 ms old is rejected`.
  - `the entrant stops using a pass after 55 s`: blocked at `55_001`, while peers still accept `enter` at `59_999`.
  - `simultaneous locks converge`: apply locks from `a` and `b` in both orders within 2 s; both results have `by === 'a'` and equal members.
  - `a false state never widens a list`: state from `x` with `['x','a']`, then state from `a` with `['a','b']`; members equal `['a']`.
  - `last member leaving or disconnecting removes the lock`: via `leave` and via `removeMember`, `size === 0`.
  - `malformed messages parse to null`: `{`, `{"t":"zzz"}`, `{"t":"admit","roomId":1}`, and 201 members.
- [ ] **Step 2: Run `npx tsx client/scripts/roomLock.check.ts`.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement the module.** Never mutate inputs.
- [ ] **Step 4: Run it again.** Expected: exit 0 and `roomLock: all checks passed`.
- [ ] **Step 5: Commit** both files: `feat: add room lock rules`.

---

### Task 3: Block movement into locked rooms

**Files:** Modify `client/src/office/layout.ts` (`resolveMove`, `lineBlockedBySolids`, `findPath`); extend `client/scripts/roomLock.check.ts`

**Interfaces — Produces:** each of the three functions gains a last parameter `blockedRooms: ReadonlySet<string> = new Set()`. Existing calls behave as before. Also:

```ts
/** Blocked room whose edge is within one CELL of the point, if any. */
export function blockedRoomNear(layout: OfficeLayout, x: number, y: number,
  blockedRooms: ReadonlySet<string>): LayoutItem | null;
export function spawnIsInside(layout: OfficeLayout, roomId: string): boolean;
```

- [ ] **Step 1: Write the checks** using a 10x10 layout with one `meeting` item `r1` at cell 4,4 sized 3x3 (160..280 px) and no walls:
  - `cannot step in`: moving from (158,220) to (162,220) with `r1` blocked leaves x at 158; without it, x becomes 162.
  - `someone touching the edge can walk away`: (158,220) to (154,220) with `r1` blocked reaches 154.
  - `path goes around`: `findPath` from (60,220) to (380,220) with `r1` blocked is non-empty, and no waypoint satisfies `roomAt(...)?.id === 'r1'`.
  - `line through a blocked room is blocked`: true with `r1`, false without.
  - `spawnIsInside`: true with a spawn at cell 5,5; false with one at 0,0.
- [ ] **Step 2: Run the check script.** Expected: FAIL on `cannot step in`.
- [ ] **Step 3: Implement.** Test the avatar's centre point with `roomAt(...)`, not its radius; a radius test would trap someone at the edge. In the grid functions, test cell centres. Do not add blocked rooms to `_solidCache`, which is keyed only by layout.
- [ ] **Step 4: Run the check script, then `npm run build`.** Expected: both pass.
- [ ] **Step 5: Commit:** `feat: block movement into locked rooms`.

---

### Task 4: Wave

**Files:** Modify `client/src/office/sfx.ts`, `client/src/lib/notifications.ts`, `client/src/pages/OfficeRoom.tsx`

**Interfaces — Produces:** `playChime(): void` in `sfx.ts`; `notifyRequest(opts: { title: string; icon: string; actionLabel: string; onAction: () => void; desktop: boolean; officeName?: string; id: string }): void` in `notifications.ts`. It shows a 10 s toast with the action, plays no sound itself, and calls `showDesktopNotification` only when `desktop` is true. Task 5 uses both.

- [ ] **Step 1: Add `playChime`**, a soft two-note synthesized sound following `playFootstep`'s structure, silent if the audio context is not running. Add `notifyRequest`.
- [ ] **Step 2: Send.** Add `onWave: (id: string) => void` to `PeopleGroup` and a `Hand` icon `RowAction` labelled `Wave at <name>` before follow, in both groups. If the target's roster entry has `dnd`, show `<name> is in Do Not Disturb` and send nothing. Otherwise call `sendSignal(id, { type: 'wave' })` and show `You waved at <name>`.
- [ ] **Step 3: Receive.** Replace the no-op `onSignal`. Handle only an object with `type === 'wave'`, from a sender present in `playersRef`, when `dndRef.current` is false, at most once per sender per 5 s. Take the name from `namesRef`. Play the chime and show `<name> waved at you` with `Go to them`, which calls `setFollowing(from)`. Pass `desktop: notificationsEnabledRef.current`.
- [ ] **Step 4: Verify.** `npm run build` passes. In two browsers: a wave arrives with sound; `Go to them` walks over; in Do Not Disturb nothing arrives and the sender is told; five quick waves show one toast.
- [ ] **Step 5: Commit:** `feat: wave at a teammate`.

---

### Task 5: Lock, knock and confidential audio

**Files:** Modify `client/src/office/voice-livekit.ts`, `client/src/office/render.ts`, `client/src/pages/OfficeRoom.tsx`, `README.md`; create `client/src/components/RoomLockBar.tsx`

**Interfaces — Consumes:** everything produced by Tasks 2, 3 and 4.

**Produces on `LiveKitVoice`:**

```ts
onLockMessage?: (from: string, msg: LockMessage) => void;
onPeerGone?: (userId: string) => void;                 // ParticipantDisconnected
onConnectionChange?: (state: 'connected' | 'lost') => void;
sendLock(msg: LockMessage, to?: string[]): Promise<void>; // reliable, topic 'room-lock'
allowOnly(ids: string[] | null): void;                 // null = everyone
```

- [ ] **Step 1: Voice layer.** On `RoomEvent.DataReceived` with topic `room-lock`, use the event's participant identity (or its `participantIdentity` argument) as sender; drop the message if neither exists or parsing fails. Report `connected` after `connect` and on `Reconnected`. Report `lost` on `Reconnecting` (full reconnect) and `Disconnected`, but not on `SignalReconnecting`. `destroy()` must not report `lost`.
- [ ] **Step 2: State.** Add `locksRef` plus a `locks` state copy. One `commitLocks(next)` function updates both and then calls `allowOnly`: the other members if `lockOf(next, me)` exists, otherwise `null`. Skip `allowOnly` when the allowed set is unchanged. All lock changes go through it. A `dispatchLock(msg)` applies a message as yourself and, if accepted, sends it to everyone.
- [ ] **Step 3: Receive.** Apply messages with `senderRoomId` from that player's position. On `sync`, if you are a member of a lock, reply to the sender with `stateMessage`. On `knock`, if you are a member and the sender is not, at most once per sender per 10 s, play the chime and show `<name> is knocking` with `Let in`, which dispatches `admit`. Knocks ignore Do Not Disturb. On `onPeerGone`, use `removeMember`. On `connected`, send `sync` immediately and again after 3 s.
- [ ] **Step 4: The 250 ms loop.** In this order, for the current user:
  1. In a locked room with a usable pass, not a member: dispatch `enter`.
  2. In a locked room, neither: call `moveToSpawn()` and show `<room> is locked`.
  3. A member whose position is now outside: dispatch `leave`, which reopens audio only after they are out.
  4. For every other member of any lock, if their position has been outside that room for 3 s continuously, use `removeMember`. This catches a client that never sends `leave`; the 3 s covers messages arriving out of order.

  `moveToSpawn()` sets the position to `spawnPoint(layout)`, clears following, and calls `sendMove`.
- [ ] **Step 5: Connection loss.** On `lost` while a member: call `moveToSpawn()` first, then clear all locks, then show `Voice dropped, so you left the locked room. Knock to go back in.` On `lost` otherwise, clear all locks. This order keeps audio restricted until the person is outside.
- [ ] **Step 6: Movement.** Pass `blockedRooms(locksRef.current, profile.id, Date.now())` to `resolveMove`, `lineBlockedBySolids` and `findPath` in the render loop.
- [ ] **Step 7: `RoomLockBar`.** A pill over the bottom centre of the canvas, clear of the joystick, usable at 360 px wide. Props: `mode: 'unlocked' | 'locked' | 'outside'`, `roomName: string`, `memberNames: string[]`, `disabledReason: string | null`, `knockWaiting: boolean`, and `onLock`, `onUnlock`, `onKnock`.
  - `unlocked`: `Lock` button. Disabled with visible text `Voice is not connected` or `The spawn point is in this room`.
  - `locked`: room name, padlock, member names, `Chat is visible to the whole office`, `Unlock` button.
  - `outside`: shown when `blockedRoomNear` finds a room: `<room> is locked` and `Knock`, disabled for 10 s after use. Send the knock only to that lock's members.

  Locking dispatches `lock` with yourself and every player whose `roomAt` is this room and who is connected to LiveKit.
- [ ] **Step 8: Canvas marker.** Add `drawRoomLocks(ctx, layout, lockedIds: ReadonlySet<string>)` to `render.ts`: an amber outline and `🔒 locked` label, in `highlightRoom`'s style. Draw it after `highlightRoom`, placing the label so the two do not overlap.
- [ ] **Step 9: README.** Add wave and locked rooms to Features. State the limits: chat is office-wide, unlocked rooms are isolated only in the browser, and whoever controls the LiveKit project is trusted.
- [ ] **Step 10: Run** the check script and `npm run build`. Expected: both pass.
- [ ] **Step 11: Verify with three browsers** (A and B inside, C outside). Record each result:
  - A locks: A and B still hear each other; C is stopped at the edge, including when following A.
  - C knocks, B lets C in: all three hear each other. C leaves and is blocked again.
  - C's pass goes unused for 60 s: C is blocked.
  - B refreshes: B reappears at spawn, is off the list and must knock.
  - C reloads the office while the room is locked: C sees it locked within 4 s. If C got inside first, C is moved to spawn.
  - B goes offline for 30 s, then returns: B is at spawn and must knock.
  - In C's console, using a temporary uncommitted debug handle on `voiceRef.current.room`, force `setSubscribed(true)` on A's microphone and on a screen share started after the lock. No media arrives.
  - A and B leave: the room unlocks for C.
- [ ] **Step 12: Commit:** `feat: lock meeting rooms with confidential audio`.
