// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { Service } from 'typedi';
import type { EvseStatus } from '../model/EvseStatus.js';

/**
 * EVSE status push state of the OCPI leader, the only consumer of the
 * Locations events, so it lives in memory:
 *  - the last EVSE status each partner acknowledged, per PATCH path; after a
 *    restart, the first recompute of each EVSE pushes once;
 *  - a queue per key (a station), so a later event reads the DB after the
 *    earlier one has pushed;
 *  - one pending timer per key, for a recompute due later (BLOCKED after the
 *    plug-in delay, retry of a rejected PATCH, batched Gireve tariff PATCH).
 */
@Service()
export class EvseStatusPushState {
  private readonly lastSent = new Map<string, EvseStatus>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<
    string,
    { at: number; timer: ReturnType<typeof setTimeout> }
  >();

  private static sentKey(partnerId: number | string, path: string): string {
    return `${partnerId} ${path}`;
  }

  isAlreadySent(
    partnerId: number | string,
    path: string,
    status: EvseStatus,
  ): boolean {
    return (
      this.lastSent.get(EvseStatusPushState.sentKey(partnerId, path)) === status
    );
  }

  recordSent(
    partnerId: number | string,
    path: string,
    status: EvseStatus,
  ): void {
    this.lastSent.set(EvseStatusPushState.sentKey(partnerId, path), status);
  }

  forget(partnerId: number | string, path: string): void {
    this.lastSent.delete(EvseStatusPushState.sentKey(partnerId, path));
  }

  /**
   * Runs the tasks of one key one after the other: the later one reads the DB
   * after the earlier one has pushed.
   */
  runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.queues.set(key, run);
    run
      .finally(() => {
        if (this.queues.get(key) === run) this.queues.delete(key);
      })
      .catch(() => undefined);
    return run;
  }

  /**
   * Runs task in delayMs, unless a timer of the same key already fires
   * sooner: the task recomputes from the DB, so the earlier run covers the
   * later need, and a burst of events gives a single run. The task logs its
   * own errors; a rejection is dropped here.
   */
  schedule(key: string, delayMs: number, task: () => Promise<unknown>): void {
    const at = Date.now() + Math.max(0, delayMs);
    const pending = this.timers.get(key);
    if (pending && pending.at <= at) return;
    if (pending) clearTimeout(pending.timer);
    const timer = setTimeout(
      () => {
        if (this.timers.get(key)?.timer === timer) this.timers.delete(key);
        task().catch(() => undefined);
      },
      Math.max(0, delayMs),
    );
    // a pending recompute must not keep the process alive
    timer.unref?.();
    this.timers.set(key, { at, timer });
  }

  cancel(key: string): void {
    const pending = this.timers.get(key);
    if (pending) clearTimeout(pending.timer);
    this.timers.delete(key);
  }

  cancelAll(): void {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /**
   * Back to a fresh start, when this pod stops being the leader: its timers
   * must not fire next to the new leader's, and what it sent tells nothing of
   * what partners hold by the time it leads again.
   */
  reset(): void {
    this.cancelAll();
    this.lastSent.clear();
  }
}
