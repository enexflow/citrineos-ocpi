// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * EvseStatusPushState: the per-station queue that makes a later EVSE status
 * recompute read the DB after the earlier one has pushed, the record of the
 * last status each partner acknowledged, and the timers of later recomputes.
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
  const GIREVE = 17;
  const OTHER = 23;

  it('remembers the last status per partner and PATCH path', () => {
    const state = new EvseStatusPushState();

    expect(state.isAlreadySent(GIREVE, path, EvseStatus.CHARGING)).toBe(false);
    state.recordSent(GIREVE, path, EvseStatus.CHARGING);
    expect(state.isAlreadySent(GIREVE, path, EvseStatus.CHARGING)).toBe(true);
    expect(state.isAlreadySent(GIREVE, path, EvseStatus.BLOCKED)).toBe(false);
    expect(
      state.isAlreadySent(GIREVE, `${path.slice(0, -1)}2`, EvseStatus.CHARGING),
    ).toBe(false);
    // another partner has not got it
    expect(state.isAlreadySent(OTHER, path, EvseStatus.CHARGING)).toBe(false);
  });

  it('forgets a status for one partner only', () => {
    const state = new EvseStatusPushState();
    state.recordSent(GIREVE, path, EvseStatus.BLOCKED);
    state.recordSent(OTHER, path, EvseStatus.BLOCKED);

    state.forget(OTHER, path);

    expect(state.isAlreadySent(GIREVE, path, EvseStatus.BLOCKED)).toBe(true);
    expect(state.isAlreadySent(OTHER, path, EvseStatus.BLOCKED)).toBe(false);
  });
});

describe('EvseStatusPushState.schedule', () => {
  let state: EvseStatusPushState;

  beforeEach(() => {
    jest.useFakeTimers();
    state = new EvseStatusPushState();
  });
  afterEach(() => {
    state.cancelAll();
    jest.useRealTimers();
  });

  it('runs the task after the delay', async () => {
    const task = jest.fn(async () => undefined);

    state.schedule('status ST1 5', 120_000, task);
    await jest.advanceTimersByTimeAsync(119_999);
    expect(task).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(task).toHaveBeenCalledTimes(1);
  });

  it('keeps one timer per key, the one that fires first', async () => {
    const early = jest.fn(async () => undefined);
    const late = jest.fn(async () => undefined);
    const earlier = jest.fn(async () => undefined);

    state.schedule('status ST1 5', 65_000, early);
    // later: covered by the run already due
    state.schedule('status ST1 5', 120_000, late);
    await jest.advanceTimersByTimeAsync(1_000);
    // sooner: replaces it
    state.schedule('status ST1 5', 10_000, earlier);
    await jest.advanceTimersByTimeAsync(200_000);

    expect(earlier).toHaveBeenCalledTimes(1);
    expect(early).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
  });

  it('gives a burst of events a single run', async () => {
    const task = jest.fn(async () => undefined);

    for (let i = 0; i < 12; i++) {
      state.schedule('gireve-tariff ST1 5', 5_000, task);
      await jest.advanceTimersByTimeAsync(100);
    }
    await jest.advanceTimersByTimeAsync(5_000);

    expect(task).toHaveBeenCalledTimes(1);
  });

  it('can schedule again once the timer has fired', async () => {
    const task = jest.fn(async () => undefined);

    state.schedule('status ST1 5', 1_000, task);
    await jest.advanceTimersByTimeAsync(1_000);
    state.schedule('status ST1 5', 1_000, task);
    await jest.advanceTimersByTimeAsync(1_000);

    expect(task).toHaveBeenCalledTimes(2);
  });

  it('keeps other keys apart', async () => {
    const evse5 = jest.fn(async () => undefined);
    const evse6 = jest.fn(async () => undefined);

    state.schedule('status ST1 5', 1_000, evse5);
    state.schedule('status ST1 6', 60_000, evse6);
    await jest.advanceTimersByTimeAsync(1_000);

    expect(evse5).toHaveBeenCalledTimes(1);
    expect(evse6).not.toHaveBeenCalled();
  });

  it('cancel and cancelAll drop pending runs', async () => {
    const a = jest.fn(async () => undefined);
    const b = jest.fn(async () => undefined);

    state.schedule('status ST1 5', 1_000, a);
    state.schedule('status ST1 6', 1_000, b);
    state.cancel('status ST1 5');
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);

    state.schedule('status ST1 5', 1_000, a);
    state.cancelAll();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a).not.toHaveBeenCalled();
  });

  it('reset drops the timers and the record of what was sent', async () => {
    const task = jest.fn(async () => undefined);
    state.schedule('status ST1 5', 1_000, task);
    state.recordSent(17, '/FR/ZET/42/ST1::1', EvseStatus.CHARGING);

    state.reset();
    await jest.advanceTimersByTimeAsync(1_000);

    expect(task).not.toHaveBeenCalled();
    expect(
      state.isAlreadySent(17, '/FR/ZET/42/ST1::1', EvseStatus.CHARGING),
    ).toBe(false);
  });

  it('drops a failed task without an unhandled rejection', async () => {
    const task = jest.fn(async () => {
      throw new Error('hasura down');
    });

    state.schedule('status ST1 5', 1_000, task);
    await jest.advanceTimersByTimeAsync(1_000);

    expect(task).toHaveBeenCalledTimes(1);
  });
});
