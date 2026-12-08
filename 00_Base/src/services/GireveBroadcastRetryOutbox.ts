// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { Service } from 'typedi';
import { v4 as uuidv4 } from 'uuid';
import { Container } from 'typedi';
import { OcpiConfigToken, type OcpiConfig } from '../config/ocpi.types.js';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { ModuleId } from '../model/ModuleId.js';
import { HttpMethod } from '@zetra/citrineos-base';
import { InterfaceRole } from '../model/InterfaceRole.js';

import { OcpiGraphqlClient } from '../graphql/index.js';
import {
  CLAIM_GIREVE_BROADCAST_RETRIES,
  FIND_GIREVE_RETRY_QUEUE,
  INSERT_GIREVE_RETRY_QUEUE,
  MARK_GIREVE_RETRY_SENT,
  RELEASE_STALE_GIREVE_RETRY_LOCKS,
  RESCHEDULE_GIREVE_RETRY,
  SUPERSEDE_PENDING_GIREVE_RETRY,
  UPDATE_GIREVE_RETRY_QUEUE,
} from '../graphql/queries/gireveBroadcastRetry.queries.js';
import type {
  SupersedePendingGireveRetryMutationResult,
  SupersedePendingGireveRetryMutationVariables,
} from '../graphql/operations.js';
import {
  computeGireveNextRetryAt,
  getGireveRetryBackoffOptions,
  type GireveRetryBackoffOptions,
} from './gireveRetryBackoff.js';

export type GireveRetryResourceType = 'session' | 'tariff' | 'cdr';

/**
 * How long the start of the last successful push of a resource is kept. Longer than any push
 * can take before it fails, so a slow failure always finds the success that overtook it.
 */
export const GIREVE_LAST_SUCCESS_TTL_MS = 10 * 60 * 1000;

/**
 * A pending row whose updatedAt is further ahead than this was rescheduled by the code before
 * the push-start guard (updatedAt = nextRetryAt): see SUPERSEDE_PENDING_GIREVE_RETRY.
 */
export const GIREVE_LEGACY_FUTURE_MARGIN_MS = 60 * 1000;

export interface GireveRetryKey {
  partnerTenantPartnerId: number;
  moduleId: ModuleId;
  resourceType: GireveRetryResourceType;
  resourceId: string;
}

export interface UpsertGireveRetryInput {
  partnerTenantPartnerId: number;
  cpoCountryCode: string;
  cpoPartyId: string;
  moduleId: ModuleId;
  interfaceRole: InterfaceRole;
  httpMethod: HttpMethod;
  resourceType: GireveRetryResourceType;
  resourceId: string;
  ocpiPath?: string;
  payload: unknown;
  lastError: string;
  /** When the failed push started: stored as the row's updatedAt (see supersedePending). */
  pushStartedAt: Date;
}

export type GireveRetryQueueItem = {
  id: string;
  partnerTenantPartnerId: number;
  cpoCountryCode: string;
  cpoPartyId: string;
  moduleId: string;
  interfaceRole: string;
  httpMethod: string;
  resourceType: string;
  resourceId: string;
  ocpiPath?: string | null;
  payload: unknown;
  attemptCount: number;
  nextRetryAt: string;
};

@Service()
export class GireveBroadcastRetryOutbox {
  /**
   * Start of the last successful push per resource, in insertion order (oldest first). In
   * memory: lost on restart, and only this process's pushes (one OCPI consumer, see #142).
   */
  private readonly lastSuccessStartedAt = new Map<string, number>();

  constructor(
    private readonly ocpiGraphqlClient: OcpiGraphqlClient,
    private readonly logger: Logger<ILogObj>,
  ) {}

  private get config(): OcpiConfig {
    return Container.get<OcpiConfig>(OcpiConfigToken);
  }

  private get backoffOptions(): GireveRetryBackoffOptions {
    return getGireveRetryBackoffOptions(this.config);
  }

  private get retryBatchSize(): number {
    return this.config.gireve?.retryBatchSize ?? 50;
  }

  private get retryStaleLockSeconds(): number {
    return this.config.gireve?.retryStaleLockSeconds ?? 900;
  }

  /**
   * Upsert a retry item using the dedupe key:
   * (moduleId, partnerTenantPartnerId, resourceType, resourceId) => latest wins.
   * A pending row keeps its attemptCount so the backoff is not reset by new
   * live failures; a row already sent restarts the backoff from scratch.
   */
  async upsertOnFailure(input: UpsertGireveRetryInput): Promise<void> {
    const now = new Date();

    // A newer push of this resource already succeeded and its supersede may have run: queuing
    // this older payload now would replay it over the newer state (slow push overtaken).
    const lastSuccess = this.lastSuccessStartedAt.get(retryKeyString(input));
    if (
      lastSuccess !== undefined &&
      lastSuccess > input.pushStartedAt.getTime()
    ) {
      this.logger.info(
        'Gireve retry outbox: failed push not queued (a newer push already succeeded)',
        {
          moduleId: input.moduleId,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          partnerTenantPartnerId: input.partnerTenantPartnerId,
          pushStartedAt: input.pushStartedAt.toISOString(),
          lastSuccessStartedAt: new Date(lastSuccess).toISOString(),
        },
      );
      return;
    }

    const findQuery = FIND_GIREVE_RETRY_QUEUE;

    const existing = await this.ocpiGraphqlClient.request<
      {
        GireveBroadcastRetryQueues: Array<
          Pick<GireveRetryQueueItem, 'id' | 'attemptCount'> & {
            status: string;
          }
        >;
      },
      {
        moduleId: ModuleId;
        partnerTenantPartnerId: number;
        resourceType: GireveRetryResourceType;
        resourceId: string;
      }
    >(findQuery, {
      moduleId: input.moduleId,
      partnerTenantPartnerId: input.partnerTenantPartnerId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
    });

    const payload = input.payload ?? {};

    const existingRow = existing.GireveBroadcastRetryQueues?.[0];

    if (!existingRow) {
      const insertQuery = INSERT_GIREVE_RETRY_QUEUE;
      const nextRetryAt = computeGireveNextRetryAt(0, this.backoffOptions, now);

      await this.ocpiGraphqlClient.request(insertQuery, {
        id: uuidv4(),
        partnerTenantPartnerId: input.partnerTenantPartnerId,
        cpoCountryCode: input.cpoCountryCode,
        cpoPartyId: input.cpoPartyId,
        moduleId: input.moduleId,
        interfaceRole: input.interfaceRole,
        httpMethod: input.httpMethod,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        ocpiPath: input.ocpiPath ?? null,
        payload,
        now,
        pushStartedAt: input.pushStartedAt,
        nextRetryAt,
        lastError: input.lastError,
      });

      this.logger.info('Gireve retry outbox: inserted pending retry', {
        moduleId: input.moduleId,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        partnerTenantPartnerId: input.partnerTenantPartnerId,
        nextRetryAt: nextRetryAt.toISOString(),
      });

      return;
    }

    const updateQuery = UPDATE_GIREVE_RETRY_QUEUE;
    const attemptCount =
      existingRow.status === 'sent' || existingRow.status === 'superseded'
        ? 0
        : (existingRow.attemptCount ?? 0);
    const nextRetryAt = computeGireveNextRetryAt(
      attemptCount,
      this.backoffOptions,
      now,
    );

    await this.ocpiGraphqlClient.request(updateQuery, {
      id: existingRow.id,
      updatedAt: input.pushStartedAt,
      nextRetryAt,
      payload,
      ocpiPath: input.ocpiPath ?? null,
      lastError: input.lastError,
      attemptCount,
    });

    this.logger.info(
      'Gireve retry outbox: refreshed pending retry payload (dedupe)',
      {
        id: existingRow.id,
        moduleId: input.moduleId,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        partnerTenantPartnerId: input.partnerTenantPartnerId,
        attemptCount,
        nextRetryAt: nextRetryAt.toISOString(),
      },
    );
  }

  /**
   * A live push of this resource just succeeded: retire its pending retry. The stored payload
   * is older than what the partner now has, and replaying it would overwrite that (e.g. an
   * ACTIVE session snapshot sent after the COMPLETED one). Only a row last written before
   * pushStartedAt is retired: a later row holds a newer failed push. Returns the number of
   * rows retired.
   */
  async supersedePending(
    key: GireveRetryKey,
    pushStartedAt: Date,
  ): Promise<number> {
    // Synchronously, before the mutation: an older push failing from now on is not queued.
    this.recordSuccess(key, pushStartedAt);
    const now = new Date();
    const res = await this.ocpiGraphqlClient.request<
      SupersedePendingGireveRetryMutationResult,
      SupersedePendingGireveRetryMutationVariables
    >(SUPERSEDE_PENDING_GIREVE_RETRY, {
      moduleId: key.moduleId,
      partnerTenantPartnerId: key.partnerTenantPartnerId,
      resourceType: key.resourceType,
      resourceId: key.resourceId,
      pushStartedAt,
      legacyFutureCutoff: new Date(
        now.getTime() + GIREVE_LEGACY_FUTURE_MARGIN_MS,
      ),
      now,
    });

    const superseded =
      res.update_GireveBroadcastRetryQueues?.affected_rows ?? 0;
    if (superseded > 0) {
      this.logger.info(
        'Gireve retry outbox: superseded pending retry by a newer push',
        { ...key, superseded },
      );
    }
    return superseded;
  }

  private recordSuccess(key: GireveRetryKey, pushStartedAt: Date): void {
    const id = retryKeyString(key);
    const startedAt = Math.max(
      pushStartedAt.getTime(),
      this.lastSuccessStartedAt.get(id) ?? 0,
    );
    // Re-insert so the Map stays ordered by recency, then drop expired entries from the front
    this.lastSuccessStartedAt.delete(id);
    this.lastSuccessStartedAt.set(id, startedAt);
    const expiredBefore = Date.now() - GIREVE_LAST_SUCCESS_TTL_MS;
    for (const [oldId, oldStartedAt] of this.lastSuccessStartedAt) {
      if (oldStartedAt >= expiredBefore) break;
      this.lastSuccessStartedAt.delete(oldId);
    }
  }

  /**
   * Reset rows stuck in processing after a crashed CronJob run.
   */
  async releaseStaleLocks(): Promise<number> {
    const staleBefore = new Date(
      Date.now() - this.retryStaleLockSeconds * 1000,
    );

    const res = await this.ocpiGraphqlClient.request<
      { update_GireveBroadcastRetryQueues: { affected_rows: number } },
      { staleBefore: Date }
    >(RELEASE_STALE_GIREVE_RETRY_LOCKS, { staleBefore });

    const released = res.update_GireveBroadcastRetryQueues?.affected_rows ?? 0;
    if (released > 0) {
      this.logger.warn('Gireve retry outbox: released stale processing locks', {
        released,
        staleBefore: staleBefore.toISOString(),
      });
    }
    return released;
  }

  /**
   * Atomically claim due rows for the current CronJob run (FOR UPDATE SKIP LOCKED).
   */
  async claimDueRetries(
    limit: number = this.retryBatchSize,
  ): Promise<GireveRetryQueueItem[]> {
    const res = await this.ocpiGraphqlClient.request<
      { claim_gireve_broadcast_retries: GireveRetryQueueItem[] },
      { batchLimit: number }
    >(CLAIM_GIREVE_BROADCAST_RETRIES, { batchLimit: limit });

    return res.claim_gireve_broadcast_retries ?? [];
  }

  async markSent(id: string): Promise<void> {
    const now = new Date();
    const mutation = MARK_GIREVE_RETRY_SENT;

    const res = await this.ocpiGraphqlClient.request<
      { update_GireveBroadcastRetryQueues: { affected_rows: number } },
      { id: string; sentAt: Date }
    >(mutation, {
      id,
      sentAt: now,
    });

    if ((res.update_GireveBroadcastRetryQueues?.affected_rows ?? 0) === 0) {
      this.logger.warn(
        'Gireve retry outbox: markSent skipped (not in processing)',
        { id },
      );
    }
  }

  async reschedule(
    id: string,
    attemptCount: number,
    nextRetryAt: Date,
    lastError: string,
  ): Promise<void> {
    const mutation = RESCHEDULE_GIREVE_RETRY;

    const res = await this.ocpiGraphqlClient.request<
      { update_GireveBroadcastRetryQueues: { affected_rows: number } },
      {
        id: string;
        attemptCount: number;
        nextRetryAt: Date;
        lastError: string;
      }
    >(mutation, {
      id,
      attemptCount,
      nextRetryAt,
      lastError,
    });

    if ((res.update_GireveBroadcastRetryQueues?.affected_rows ?? 0) === 0) {
      this.logger.warn(
        'Gireve retry outbox: reschedule skipped (not in processing)',
        { id },
      );
    }
  }
}

function retryKeyString(key: GireveRetryKey): string {
  return [
    key.partnerTenantPartnerId,
    key.moduleId,
    key.resourceType,
    key.resourceId,
  ].join('|');
}
