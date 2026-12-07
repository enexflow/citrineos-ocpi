// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import type {
  FindCdrsByTransactionIdsQueryResult,
  FindCdrsByTransactionIdsQueryVariables,
  FindEndedRoamingTransactionsQueryResult,
  FindEndedRoamingTransactionsQueryVariables,
  OcpiConfig,
  OcpiGraphqlClient,
} from '@citrineos/ocpi-base';
import {
  FIND_CDRS_BY_TRANSACTION_IDS_QUERY,
  FIND_ENDED_ROAMING_TRANSACTIONS_QUERY,
} from '@citrineos/ocpi-base';
import type { ILogObj, Logger } from 'tslog';

type CatchUpConfig = NonNullable<NonNullable<OcpiConfig['events']>['catchUp']>;

export interface CatchUpSettings {
  intervalMs: number;
  lookbackMs: number;
  minAgeMs: number;
  notBefore?: Date;
  batchSize: number;
}

export interface CatchUpRunResult {
  /** Ended roaming transactions in the window. */
  checked: number;
  /** Of those, the ones without a CDR row (not counting ones already tried). */
  missing: number;
  finished: number;
  failed: number;
}

export function catchUpSettingsFromConfig(
  config: CatchUpConfig | undefined,
): CatchUpSettings {
  return {
    intervalMs: (config?.intervalSeconds ?? 600) * 1000,
    lookbackMs: (config?.lookbackSeconds ?? 86_400) * 1000,
    minAgeMs: (config?.minAgeSeconds ?? 300) * 1000,
    notBefore: config?.notBefore ? new Date(config.notBefore) : undefined,
    batchSize: config?.batchSize ?? 200,
  };
}

/**
 * Sends the final session update and the CDR of roaming transactions whose end event was lost.
 *
 * pg NOTIFY is not persistent and the leader's RabbitMQ queues are deleted with it, so a
 * transaction that ends during a failover is never handled. The Gireve retry outbox does not
 * help: it only holds pushes that were tried and failed. This job looks for roaming
 * transactions that ended between `lookback` and `minAge` ago and have no CDR row for their
 * token owner, and runs the same end-of-transaction step as the live handler on them.
 *
 * - "No CDR row" (not "CDR not delivered"): a row that was not delivered is a failed push,
 *   which the retry outbox already handles.
 * - `minAge` leaves fresh ends to the live handler. Even if both ran, the unique key
 *   (transactionId, toTenantPartnerId) on Cdrs lets only one insert the CDR.
 * - A transaction is tried once per instance: a transaction without a tariff never gets a CDR,
 *   and retrying it every run would resend its session to the partner. It is tried again only
 *   if the attempt threw (e.g. Hasura or the partner was unreachable), or after a restart.
 *
 * Runs only on the event leader: SessionsModule starts it with its event handlers.
 */
export class TransactionEndCatchUp {
  /** Transactions.id -> end time, for ends already tried by this instance. */
  private readonly attempted = new Map<number, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  /** Set by stop(): a run in progress stops before its next transaction. */
  private stopRequested = false;
  private current?: Promise<unknown>;

  constructor(
    private readonly ocpiGraphqlClient: OcpiGraphqlClient,
    private readonly logger: Logger<ILogObj>,
    private readonly settings: CatchUpSettings,
    private readonly finishTransaction: (
      transactionId: number,
    ) => Promise<void>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Runs once right away, then every `intervalMs` after the end of the previous run. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.logger.info('Transaction-end catch-up started', {
      intervalMs: this.settings.intervalMs,
      lookbackMs: this.settings.lookbackMs,
      minAgeMs: this.settings.minAgeMs,
      notBefore: this.settings.notBefore?.toISOString(),
    });
    this.schedule(0);
  }

  /** Stops the timer. A run in progress stops before its next transaction. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.stopRequested = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.current?.catch(() => undefined);
    this.logger.info('Transaction-end catch-up stopped');
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const run = this.runOnce()
        .catch((err: unknown) => {
          this.logger.error('Transaction-end catch-up run failed', err);
        })
        .finally(() => {
          this.current = undefined;
          if (this.running) this.schedule(this.settings.intervalMs);
        });
      this.current = run;
    }, delayMs);
    this.timer.unref?.();
  }

  async runOnce(): Promise<CatchUpRunResult> {
    const result: CatchUpRunResult = {
      checked: 0,
      missing: 0,
      finished: 0,
      failed: 0,
    };
    const nowMs = this.now().getTime();
    const to = new Date(nowMs - this.settings.minAgeMs);
    let from = new Date(nowMs - this.settings.lookbackMs);
    if (this.settings.notBefore && this.settings.notBefore > from) {
      from = this.settings.notBefore;
    }
    this.forgetOlderThan(from.getTime());
    if (from >= to) return result;

    // Most ended transactions have their CDR: page through the whole window, not just the
    // oldest page, so a missing one is never hidden behind delivered ones. The listing does
    // not depend on Cdrs, so the CDRs inserted while paging do not shift the pages.
    for (
      let offset = 0;
      !this.stopRequested;
      offset += this.settings.batchSize
    ) {
      const { Transactions: page } = await this.ocpiGraphqlClient.request<
        FindEndedRoamingTransactionsQueryResult,
        FindEndedRoamingTransactionsQueryVariables
      >(FIND_ENDED_ROAMING_TRANSACTIONS_QUERY, {
        from: from.toISOString(),
        to: to.toISOString(),
        limit: this.settings.batchSize,
        offset,
      });
      result.checked += page.length;
      if (page.length > 0) {
        await this.finishMissing(page, nowMs, result);
      }
      if (page.length < this.settings.batchSize) break;
    }

    if (result.missing > 0) {
      this.logger.info('Transaction-end catch-up run done', result);
    }
    return result;
  }

  private async finishMissing(
    page: FindEndedRoamingTransactionsQueryResult['Transactions'],
    nowMs: number,
    result: CatchUpRunResult,
  ): Promise<void> {
    const { Cdrs: cdrs } = await this.ocpiGraphqlClient.request<
      FindCdrsByTransactionIdsQueryResult,
      FindCdrsByTransactionIdsQueryVariables
    >(FIND_CDRS_BY_TRANSACTION_IDS_QUERY, {
      transactionIds: page.map((t) => t.id),
    });
    const withCdr = new Set(
      cdrs.map((c) => `${c.transactionId}:${c.toTenantPartnerId}`),
    );
    const missing = page.filter(
      (t) =>
        !withCdr.has(`${t.id}:${t.authorization?.tenantPartnerId}`) &&
        !this.attempted.has(t.id),
    );
    result.missing += missing.length;

    for (const transaction of missing) {
      if (this.stopRequested) return;
      this.logger.warn(
        `Transaction-end catch-up: transaction ${transaction.id} ended at ${transaction.endTime} without a CDR, sending its final session update and CDR`,
        { partnerId: transaction.authorization?.tenantPartnerId },
      );
      try {
        await this.finishTransaction(transaction.id);
        this.attempted.set(
          transaction.id,
          new Date(transaction.endTime ?? nowMs).getTime(),
        );
        result.finished += 1;
      } catch (err) {
        result.failed += 1;
        this.logger.error(
          `Transaction-end catch-up: transaction ${transaction.id} failed, retried next run`,
          err,
        );
      }
    }
  }

  /** Ends before the window are never queried again: drop them. */
  private forgetOlderThan(fromMs: number): void {
    for (const [id, endMs] of this.attempted) {
      if (endMs < fromMs) this.attempted.delete(id);
    }
  }
}
