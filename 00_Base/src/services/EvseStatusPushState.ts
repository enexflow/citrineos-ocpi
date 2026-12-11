// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { Service } from 'typedi';
import type { EvseStatus } from '../model/EvseStatus.js';

/**
 * Last EVSE status every partner acknowledged, per PATCH path, and a per-key
 * queue. In memory: the OCPI leader is the only consumer. After a restart, the
 * first recompute of each EVSE pushes once.
 */
@Service()
export class EvseStatusPushState {
  private readonly lastSent = new Map<string, EvseStatus>();
  private readonly queues = new Map<string, Promise<unknown>>();

  isAlreadySent(path: string, status: EvseStatus): boolean {
    return this.lastSent.get(path) === status;
  }

  recordSent(path: string, status: EvseStatus): void {
    this.lastSent.set(path, status);
  }

  forget(path: string): void {
    this.lastSent.delete(path);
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
}
