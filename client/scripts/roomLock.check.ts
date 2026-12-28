// Run: npx tsx client/scripts/roomLock.check.ts
import assert from 'node:assert/strict';
import {
  applyLockMessage, blockedRooms, lockOf, parseLockMessage, removeMember, stateMessage,
  type LockMessage, type Locks,
} from '../src/office/roomLock';
import {
  blockedRoomNear, findPath, lineBlockedBySolids, resolveMove, roomAt, spawnIsInside,
} from '../src/office/layout';
import type { LayoutItem, OfficeLayout } from '../src/types';

const check = (name: string, fn: () => void) => {
  try {
    fn();
  } catch (err) {
    console.error(`FAILED: ${name}`);
    throw err;
  }
};
const none: Locks = new Map();
const apply = (locks: Locks, from: string, msg: LockMessage, now = 0, senderRoomId: string | null = 'r1') =>
  applyLockMessage(locks, from, msg, { now, senderRoomId });
const lock = (...members: string[]): LockMessage => ({ t: 'lock', roomId: 'r1', members });
const members = (locks: Locks) => [...(locks.get('r1')?.members ?? [])].sort();
const admitX: LockMessage = { t: 'admit', roomId: 'r1', userId: 'x' };
const enter: LockMessage = { t: 'enter', roomId: 'r1' };
const leave: LockMessage = { t: 'leave', roomId: 'r1' };
const locked = apply(none, 'a', lock('a', 'b'));

check('a member can lock, and an outsider is blocked', () => {
  assert.equal(blockedRooms(locked, 'x', 0).has('r1'), true);
  assert.equal(blockedRooms(locked, 'a', 0).has('r1'), false);
});

check('lock from outside the room is rejected', () => {
  assert.equal(apply(none, 'a', lock('a'), 0, null), none);
  assert.equal(apply(none, 'x', lock('a')), none);
});

check('forged admit and unlock from an outsider are rejected', () => {
  assert.equal(apply(locked, 'x', admitX), locked);
  assert.equal(apply(locked, 'x', { t: 'unlock', roomId: 'r1' }), locked);
  assert.equal(apply(locked, 'b', { t: 'unlock', roomId: 'r1' }).size, 0);
});

check('admit, enter, leave', () => {
  const admitted = apply(locked, 'b', admitX);
  assert.equal(blockedRooms(admitted, 'x', 0).has('r1'), false);
  assert.equal(lockOf(admitted, 'x'), null);
  const entered = apply(admitted, 'x', enter, 10);
  assert.equal(lockOf(entered, 'x')?.roomId, 'r1');
  const left = apply(entered, 'x', leave, 20);
  assert.equal(blockedRooms(left, 'x', 20).has('r1'), true);
  assert.equal(apply(left, 'x', enter, 30), left, 'a pass works once');
});

check('enter without a pass, or with an expired one, is rejected', () => {
  assert.equal(apply(locked, 'x', enter), locked);
  const admitted = apply(locked, 'a', admitX);
  assert.equal(apply(admitted, 'x', enter, 60_001), admitted);
});

check('the entrant stops using a pass after 55 s', () => {
  const admitted = apply(locked, 'a', admitX);
  assert.equal(blockedRooms(admitted, 'x', 54_999).has('r1'), false);
  assert.equal(blockedRooms(admitted, 'x', 55_001).has('r1'), true);
  assert.equal(lockOf(apply(admitted, 'x', enter, 59_999), 'x')?.roomId, 'r1');
});

check('simultaneous locks converge', () => {
  const ab = apply(apply(none, 'a', lock('a', 'b')), 'b', lock('a', 'b', 'c'), 100);
  const ba = apply(apply(none, 'b', lock('a', 'b', 'c')), 'a', lock('a', 'b'), 100);
  assert.equal(ab.get('r1')?.by, 'a');
  assert.equal(ba.get('r1')?.by, 'a');
  assert.deepEqual(members(ab), members(ba));
  assert.equal(apply(apply(none, 'b', lock('a', 'b')), 'a', lock('a'), 2_001).get('r1')?.by, 'b');
});

check('a false state never widens a list', () => {
  const state = (from: string, ...m: string[]): LockMessage => ({ t: 'state', roomId: 'r1', by: from, members: m, passes: {} });
  const poisoned = apply(none, 'x', state('x', 'x', 'a'));
  assert.deepEqual(members(apply(poisoned, 'a', state('a', 'a', 'b'))), ['a']);
  assert.equal(apply(locked, 'x', state('a', 'a', 'b')), locked, 'sender must be on the list it sends');
  assert.equal(apply(locked, 'x', state('x', 'a', 'x')), locked, 'an outsider cannot evict insiders');
});

check('a newcomer learns members and passes from state', () => {
  const admitted = apply(locked, 'a', admitX);
  const learned = apply(none, 'a', stateMessage(admitted.get('r1')!, 20_000), 500_000);
  assert.deepEqual(members(learned), ['a', 'b']);
  assert.equal(learned.get('r1')?.passes.get('x'), 540_000);
});

check('last member leaving or disconnecting removes the lock', () => {
  const solo = apply(none, 'a', lock('a'));
  assert.equal(apply(solo, 'a', leave).size, 0);
  assert.equal(removeMember(solo, 'a').size, 0);
  assert.equal(removeMember(solo, 'z'), solo);
  assert.deepEqual(members(removeMember(locked, 'a')), ['b']);
});

check('sync from someone on the list drops them: they reconnected', () => {
  assert.deepEqual(members(apply(locked, 'b', { t: 'sync' })), ['a']);
});

check('sync and knock from an outsider never change state', () => {
  assert.equal(apply(locked, 'x', { t: 'sync' }), locked);
  assert.equal(apply(locked, 'x', { t: 'knock', roomId: 'r1' }), locked);
});

check('malformed messages parse to null', () => {
  const parse = (s: string) => parseLockMessage(new TextEncoder().encode(s));
  assert.equal(parse('{'), null);
  assert.equal(parse('null'), null);
  assert.equal(parse('{"t":"zzz"}'), null);
  assert.equal(parse('{"t":"admit","roomId":1}'), null);
  assert.equal(parse(JSON.stringify({ t: 'enter', roomId: 'r'.repeat(101) })), null);
  assert.equal(parse(JSON.stringify(lock(...Array.from({ length: 201 }, (_, i) => `u${i}`)))), null);
  assert.deepEqual(parse(JSON.stringify(lock('a'))), lock('a'));
  const clamped = parse(JSON.stringify({ t: 'state', roomId: 'r1', by: 'a', members: ['a'], passes: { x: 9e9 } }));
  assert.equal(clamped?.t === 'state' && clamped.passes.x, 60_000);
});

// One 3x3 room (160..280 px) in the middle of a 10x10 floor, without walls.
const room: LayoutItem = { id: 'r1', type: 'meeting', x: 4, y: 4, w: 3, h: 3 };
const floor = (...extra: LayoutItem[]): OfficeLayout => ({ width: 10, height: 10, items: [room, ...extra] });
const layout = floor();
const r1 = new Set(['r1']);

check('cannot step into a blocked room', () => {
  assert.equal(resolveMove(layout, { x: 158, y: 220 }, { x: 162, y: 220 }, r1).x, 158);
  assert.equal(resolveMove(layout, { x: 158, y: 220 }, { x: 162, y: 220 }).x, 162);
});

check('someone touching the edge can walk away and along it', () => {
  assert.equal(resolveMove(layout, { x: 158, y: 220 }, { x: 154, y: 220 }, r1).x, 154);
  assert.equal(resolveMove(layout, { x: 158, y: 220 }, { x: 158, y: 224 }, r1).y, 224);
});

check('path goes around a blocked room', () => {
  const path = findPath(layout, { x: 60, y: 220 }, { x: 380, y: 220 }, r1);
  assert.ok(path && path.length > 0);
  assert.ok(path.every((p) => roomAt(layout, p.x, p.y)?.id !== 'r1'));
});

check('line through a blocked room is blocked', () => {
  assert.equal(lineBlockedBySolids(layout, { x: 60, y: 220 }, { x: 380, y: 220 }, r1), true);
  assert.equal(lineBlockedBySolids(layout, { x: 60, y: 220 }, { x: 380, y: 220 }), false);
});

check('blockedRoomNear', () => {
  assert.equal(blockedRoomNear(layout, 125, 220, r1)?.id, 'r1');
  assert.equal(blockedRoomNear(layout, 115, 220, r1), null);
  assert.equal(blockedRoomNear(layout, 125, 220, new Set()), null);
});

check('spawnIsInside', () => {
  const spawn = (x: number, y: number): LayoutItem => ({ id: 's', type: 'spawn', x, y, w: 1, h: 1 });
  assert.equal(spawnIsInside(floor(spawn(5, 5)), 'r1'), true);
  assert.equal(spawnIsInside(floor(spawn(0, 0)), 'r1'), false);
});

console.log('roomLock: all checks passed');
