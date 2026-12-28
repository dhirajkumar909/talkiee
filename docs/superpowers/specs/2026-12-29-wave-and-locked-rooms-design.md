# Wave / knock and locked rooms

Status: approved 2026-12-29

## Intent

- Wave: get one person's attention without walking over and hoping they notice.
- Locked rooms: stop other people entering a meeting room, and keep the conversation confidential, even from an office member running a modified client.

## Goals

- Wave at a person from the people list. They get a toast, a sound and a desktop notification, with a "Go to them" action.
- Anyone inside a meeting room or phone booth can lock or unlock it.
- People outside a locked room cannot walk in. They can knock, and anyone inside can let them in.
- While a room is locked, LiveKit delivers voice and screen shares from inside only to people on the room's list.

## Non-goals

- Chat stays office-wide. The room shows "Chat is visible to the whole office" while locked.
- Unlocked rooms keep today's behaviour: their audio isolation is enforced only in the browser.
- No end-to-end encryption. Whoever controls the LiveKit project or its keys is trusted.
- No protection against someone on the list recording or relaying the conversation.
- No saved locks, scheduled locks or admin override.

## Anti-goals

- The UI must never show "locked" when audio protection is not active.

## Behaviour

### Wave

- A wave button sits beside follow and mute in the people list. Clicking an avatar still means follow.
- "Go to them" starts the existing follow.
- If the target is in Do Not Disturb, no wave is sent and the sender sees "<name> is in Do Not Disturb".
- The receiver also ignores waves while in Do Not Disturb, and shows at most one per sender every 5 seconds.
- Desktop notifications follow the existing notification setting.
- Waves use `OfficeChannel.sendSignal`, so they work without voice.

### Lock

- The lock button appears when you are in a meeting room or booth. It is disabled with a reason if voice is not connected.
- Locking puts everyone currently in the room on its list. The names are shown to everyone inside, so an unexpected person is visible.
- The lock covers the room's floor area, not its door, because rooms can be drawn without walls.
- An outsider is stopped at the edge and sees "<room> is locked" with a Knock button. Follow and pathfinding also treat the area as blocked.
- A knock shows everyone inside "<name> is knocking" with a "Let in" action. A person can knock once every 10 seconds. Knocks still show in Do Not Disturb, because they concern the room.
- "Let in" gives that person a pass for 60 seconds. They join the list when they enter. The room stays locked.
- Walking out or disconnecting removes you from the list. Returning needs a new knock. This includes a page refresh.
- Someone found inside without being on the list is moved to the spawn point.
- The lock ends when anyone on the list unlocks it or when the list is empty.

## Approaches

1. Live lock over the Supabase channel. Smallest, but a modified client can still listen. Rejected: not confidential.
2. A separate LiveKit room per locked room, with tokens issued by the server. Confidential, but needs server-side membership state and reconnects voice on entry.
3. LiveKit subscription permissions (chosen). Each person inside tells LiveKit which identities may receive their tracks. No second room, migration or token change.

The goal of confidentiality is the user's decision. Choosing 3 over 2 is the author's call.

## Technical design

- On lock, each person on the list calls `room.localParticipant.setTrackSubscriptionPermissions(false, list)`, with `allowAll: true` for each listed identity. Unlocking or leaving calls it with `true`.
- The SDK (2.23.0) resends these permissions after a reconnect. They apply to all of a participant's tracks, including screen shares started later.
- Lock, unlock, knock and admit messages use LiveKit data messages, not Supabase broadcast. LiveKit supplies the sender's identity from the server-issued token. Supabase broadcast payloads carry a self-declared `userId`, which could be forged.
- For a locked room, clients accept unlock and admit messages only from identities on its list. The sender is taken from LiveKit, never from the message body.
- Positions never decide whether a lock is accepted, because they can be forged. When people report conflicting lists, only those on both lists stay. Someone outside who hears conflicting lists cannot be let in.
- Each person inside announces who may receive their audio. The room shows "locked" only when everyone listed has confirmed a list no wider than the one shown. Until then it shows "Not private yet" and names who is missing.
- Names in the lock list and in knocks come from the member table and include the username, because presence names can be forged.
- People inside resend lock state to anyone who joins the office.
- Positions come from Supabase and can be forged. A position alone never adds anyone to a locked room's list; a pass is required. At lock time the visible list of names is the safeguard.
- When leaving, protection is removed only after the client is outside the room.
- List rules live in one pure module, `client/src/office/roomLock.ts`. LiveKit calls stay in `voice-livekit.ts`. Movement blocking extends `resolveMove` and `findPath`.

## Verification

1. First, before building the UI: with two test clients, confirm that LiveKit refuses a forced `setSubscribed(true)` from an unlisted client, and cuts off a client that was already subscribed. The documentation found does not state this explicitly. If either check fails, stop and return to approach 2.
2. A small assert-based check for `roomLock.ts`: lock, forged admit, forged unlock, expired pass, leave, simultaneous locks, empty room.
3. Three browsers: wave, Do Not Disturb, lock, knock, let in, refresh inside, and a late joiner.
4. `npm run build`.

## Left to the builder

Wording, icons, sounds and exact button placement, matching the existing room UI.
