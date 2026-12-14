// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * EvseStatusPushState: the per-station queue that makes a later EVSE status
 * recompute read the DB after the earlier one has pushed, and the record of
 * the last status every partner acknowledged.
 */

import 'reflect-metadata';
import { EvseStatusPushState } from '../EvseStatusPushState';
import { EvseStatus } from '../../model/EvseStatus';

/** A promise resolved from outside, to hold a task while another is queued. */
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe('EvseStatusPushState.runExclusive', () => {
  let state: EvseStatusPushState;

  beforeEach(() => {
    state = new EvseStatusPushState();
  });

  it('runs the tasks of one station one after the other, in call order', async () => {
    const order: string[] = [];
    const first = deferred();

    const a = state.runExclusive('ST1', async () => {
      order.push('a:start');
      await first.promise;
      order.push('a:end');
    });
    const b = state.runExclusive('ST1', async () => {
      order.push('b:start');
    });

    // b waits while a is held (let every pending microtask run first)
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual(['a:start']);

    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start']);
  });

  it('does not hold other stations', async () => {
    const order: string[] = [];
    const held = deferred();

    const a = state.runExclusive('ST1', async () => {
      await held.promise;
      order.push('ST1');
    });
    await state.runExclusive('ST2', async () => {
      order.push('ST2');
    });

    expect(order).toEqual(['ST2']);
    held.resolve();
    await a;
    expect(order).toEqual(['ST2', 'ST1']);
  });

  it('keeps going after a failed task, and reports the failure to its caller', async () => {
    const failing = state.runExclusive('ST1', async () => {
      throw new Error('hasura down');
    });
    const next = state.runExclusive('ST1', async () => 'pushed');

    await expect(failing).rejects.toThrow('hasura down');
    await expect(next).resolves.toBe('pushed');
  });
});

describe('EvseStatusPushState last status sent', () => {
  const path = '/FR/ZET/FR*ZET*P000880/24BZ4404C::1';

  it('remembers the last status per PATCH path', () => {
    const state = new EvseStatusPushState();

    expect(state.isAlreadySent(path, EvseStatus.CHARGING)).toBe(false);
    state.recordSent(path, EvseStatus.CHARGING);
    expect(state.isAlreadySent(path, EvseStatus.CHARGING)).toBe(true);
    expect(state.isAlreadySent(path, EvseStatus.BLOCKED)).toBe(false);
    expect(
      state.isAlreadySent(`${path.slice(0, -1)}2`, EvseStatus.CHARGING),
    ).toBe(false);
  });

  it('forgets a status, so the next recompute sends it again', () => {
    const state = new EvseStatusPushState();
    state.recordSent(path, EvseStatus.BLOCKED);

    state.forget(path);

    expect(state.isAlreadySent(path, EvseStatus.BLOCKED)).toBe(false);
  });
});
