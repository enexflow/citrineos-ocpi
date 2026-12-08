// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { Container } from 'typedi';
import type { Logger } from 'tslog';
import { InterfaceRole } from '../../model/InterfaceRole';
import { ModuleId } from '../../model/ModuleId';
import { OcpiConfigToken } from '../../config/ocpi.types';
import {
  GIREVE_LAST_SUCCESS_TTL_MS,
  GIREVE_LEGACY_FUTURE_MARGIN_MS,
  GireveBroadcastRetryOutbox,
} from '../GireveBroadcastRetryOutbox';
import {
  INSERT_GIREVE_RETRY_QUEUE,
  RESCHEDULE_GIREVE_RETRY,
  SUPERSEDE_PENDING_GIREVE_RETRY,
} from '../../graphql/queries/gireveBroadcastRetry.queries';

jest.mock('@zetra/citrineos-base', () => ({
  HttpMethod: {
    Patch: 'PATCH',
    Put: 'PUT',
  },
}));

const { HttpMethod } = require('@zetra/citrineos-base');

const PUSH_STARTED_AT = new Date('2026-12-07T10:00:00.000Z');

describe('GireveBroadcastRetryOutbox', () => {
  const mockLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  } as unknown as Logger<unknown>;

  beforeEach(() => {
    jest.clearAllMocks();
    Container.set(OcpiConfigToken, {
      gireve: {
        retryIntervalSeconds: 300,
        retryBatchSize: 50,
        retryStaleLockSeconds: 900,
      },
    } as any);
  });

  it('inserts a new row when no dedupe match exists', async () => {
    const mockOcpiGraphqlClient = {
      request: jest
        .fn()
        .mockResolvedValueOnce({ GireveBroadcastRetryQueues: [] })
        .mockResolvedValueOnce({
          insert_GireveBroadcastRetryQueues_one: { id: 'new' },
        }),
    };

    const outbox = new GireveBroadcastRetryOutbox(
      mockOcpiGraphqlClient as any,
      mockLogger as any,
    );

    await outbox.upsertOnFailure({
      partnerTenantPartnerId: 7,
      cpoCountryCode: 'FR',
      cpoPartyId: 'ZET',
      moduleId: ModuleId.Sessions,
      interfaceRole: InterfaceRole.RECEIVER,
      httpMethod: HttpMethod.Patch,
      resourceType: 'session',
      resourceId: 'sess-001',
      ocpiPath: '/FR/ZET/sess-001',
      payload: { id: 'sess-001' },
      lastError: 'non-2xx',
      pushStartedAt: PUSH_STARTED_AT,
    });

    expect(mockOcpiGraphqlClient.request).toHaveBeenCalledTimes(2);
    const [insert, insertVariables] =
      mockOcpiGraphqlClient.request.mock.calls[1];
    // updatedAt is the start of the failed push, not when its failure was written
    expect(String(insert)).toMatch(/updatedAt: \$pushStartedAt/);
    expect(insertVariables.pushStartedAt).toBe(PUSH_STARTED_AT);
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Gireve retry outbox: inserted pending retry',
      expect.objectContaining({
        resourceId: 'sess-001',
        partnerTenantPartnerId: 7,
      }),
    );
  });

  it('refreshes payload on dedupe without incrementing attemptCount', async () => {
    const mockOcpiGraphqlClient = {
      request: jest
        .fn()
        .mockResolvedValueOnce({
          GireveBroadcastRetryQueues: [
            { id: 'existing-id', status: 'pending', attemptCount: 2 },
          ],
        })
        .mockResolvedValueOnce({
          update_GireveBroadcastRetryQueues_by_pk: { id: 'existing-id' },
        }),
    };

    const outbox = new GireveBroadcastRetryOutbox(
      mockOcpiGraphqlClient as any,
      mockLogger as any,
    );

    await outbox.upsertOnFailure({
      partnerTenantPartnerId: 7,
      cpoCountryCode: 'FR',
      cpoPartyId: 'ZET',
      moduleId: ModuleId.Tariffs,
      interfaceRole: InterfaceRole.RECEIVER,
      httpMethod: HttpMethod.Put,
      resourceType: 'tariff',
      resourceId: 'tariff-42',
      payload: { id: 'tariff-42', currency: 'EUR' },
      lastError: 'timeout',
      pushStartedAt: PUSH_STARTED_AT,
    });

    expect(mockOcpiGraphqlClient.request).toHaveBeenCalledTimes(2);
    const updateCall = mockOcpiGraphqlClient.request.mock.calls[1];
    expect(updateCall[1]).toEqual(
      expect.objectContaining({
        id: 'existing-id',
        lastError: 'timeout',
        payload: { id: 'tariff-42', currency: 'EUR' },
        updatedAt: PUSH_STARTED_AT,
      }),
    );
    // A reused sent/superseded row must not keep its old sentAt while pending again
    expect(String(updateCall[0])).toMatch(/sentAt: null/);
    // attemptCount kept (not incremented) and backoff based on it: 300 * 2^2
    expect(updateCall[1].attemptCount).toBe(2);
    expect(updateCall[1].nextRetryAt.getTime() - Date.now()).toBeGreaterThan(
      1190 * 1000,
    );
    expect(
      updateCall[1].nextRetryAt.getTime() - Date.now(),
    ).toBeLessThanOrEqual(1200 * 1000);
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Gireve retry outbox: refreshed pending retry payload (dedupe)',
      expect.objectContaining({
        id: 'existing-id',
        resourceId: 'tariff-42',
      }),
    );
  });

  it.each(['sent', 'superseded'])(
    'restarts the backoff when the deduped row was already %s',
    async (status) => {
      const mockOcpiGraphqlClient = {
        request: jest
          .fn()
          .mockResolvedValueOnce({
            GireveBroadcastRetryQueues: [
              { id: 'sent-id', status, attemptCount: 5 },
            ],
          })
          .mockResolvedValueOnce({
            update_GireveBroadcastRetryQueues_by_pk: { id: 'sent-id' },
          }),
      };

      const outbox = new GireveBroadcastRetryOutbox(
        mockOcpiGraphqlClient as any,
        mockLogger as any,
      );

      await outbox.upsertOnFailure({
        partnerTenantPartnerId: 7,
        cpoCountryCode: 'FR',
        cpoPartyId: 'ZET',
        moduleId: ModuleId.Sessions,
        interfaceRole: InterfaceRole.RECEIVER,
        httpMethod: HttpMethod.Patch,
        resourceType: 'session',
        resourceId: 'sess-001',
        payload: { id: 'sess-001' },
        lastError: 'non-2xx',
        pushStartedAt: PUSH_STARTED_AT,
      });

      const updateCall = mockOcpiGraphqlClient.request.mock.calls[1];
      expect(updateCall[1].attemptCount).toBe(0);
      expect(
        updateCall[1].nextRetryAt.getTime() - Date.now(),
      ).toBeLessThanOrEqual(300 * 1000);
    },
  );

  it('claims due retries via the SQL claim function', async () => {
    const mockOcpiGraphqlClient = {
      request: jest.fn().mockResolvedValue({
        claim_gireve_broadcast_retries: [
          { id: 'claimed-1', resourceId: 'sess-001', attemptCount: 1 },
        ],
      }),
    };

    const outbox = new GireveBroadcastRetryOutbox(
      mockOcpiGraphqlClient as any,
      mockLogger as any,
    );

    const items = await outbox.claimDueRetries(10);

    expect(items).toHaveLength(1);
    expect(mockOcpiGraphqlClient.request).toHaveBeenCalledWith(
      expect.anything(),
      { batchLimit: 10 },
    );
  });

  it('releases stale processing locks', async () => {
    const mockOcpiGraphqlClient = {
      request: jest.fn().mockResolvedValue({
        update_GireveBroadcastRetryQueues: { affected_rows: 2 },
      }),
    };

    const outbox = new GireveBroadcastRetryOutbox(
      mockOcpiGraphqlClient as any,
      mockLogger as any,
    );

    const released = await outbox.releaseStaleLocks();

    expect(released).toBe(2);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Gireve retry outbox: released stale processing locks',
      expect.objectContaining({ released: 2 }),
    );
  });

  it('supersedes only the pending row of the pushed resource', async () => {
    const mockOcpiGraphqlClient = {
      request: jest.fn().mockResolvedValue({
        update_GireveBroadcastRetryQueues: { affected_rows: 1 },
      }),
    };
    const outbox = new GireveBroadcastRetryOutbox(
      mockOcpiGraphqlClient as any,
      mockLogger as any,
    );

    const pushStartedAt = new Date('2026-12-07T10:00:00.000Z');
    const superseded = await outbox.supersedePending(
      {
        partnerTenantPartnerId: 7,
        moduleId: ModuleId.Sessions,
        resourceType: 'session',
        resourceId: 'FR*ZET*R004556',
      },
      pushStartedAt,
    );

    expect(superseded).toBe(1);
    const [mutation, variables] = mockOcpiGraphqlClient.request.mock.calls[0];
    expect(mutation).toBe(SUPERSEDE_PENDING_GIREVE_RETRY);
    expect(variables).toEqual({
      moduleId: ModuleId.Sessions,
      partnerTenantPartnerId: 7,
      resourceType: 'session',
      resourceId: 'FR*ZET*R004556',
      pushStartedAt,
      legacyFutureCutoff: expect.any(Date),
      now: expect.any(Date),
    });
    // A processing row is being replayed right now: markSent/reschedule settle it.
    expect(String(mutation)).toMatch(/status: \{ _eq: "pending" \}/);
    // A row written after the push started holds a newer failed push (e.g. COMPLETED)
    expect(String(mutation)).toMatch(/updatedAt: \{ _lte: \$pushStartedAt \}/);
  });

  // Before this code, reschedule set updatedAt = nextRetryAt (up to 24 h ahead): such a row
  // would never pass updatedAt <= pushStartedAt and would be replayed over a newer push.
  it('also supersedes a legacy row whose updatedAt is more than a minute ahead', async () => {
    const request = jest.fn().mockResolvedValue({
      update_GireveBroadcastRetryQueues: { affected_rows: 1 },
    });
    const outbox = new GireveBroadcastRetryOutbox(
      { request } as any,
      mockLogger as any,
    );

    const before = Date.now();
    await outbox.supersedePending(
      {
        partnerTenantPartnerId: 7,
        moduleId: ModuleId.Sessions,
        resourceType: 'session',
        resourceId: 'FR*ZET*R004556',
      },
      new Date(),
    );

    const [mutation, variables] = request.mock.calls[0];
    expect(String(mutation)).toMatch(
      /updatedAt: \{ _gt: \$legacyFutureCutoff \}/,
    );
    expect(variables.legacyFutureCutoff.getTime()).toBeGreaterThanOrEqual(
      before + GIREVE_LEGACY_FUTURE_MARGIN_MS,
    );
    expect(variables.legacyFutureCutoff.getTime()).toBeLessThanOrEqual(
      Date.now() + GIREVE_LEGACY_FUTURE_MARGIN_MS,
    );
  });

  // In an incident, a retired row must not look like a delivery.
  it('marks a superseded row as superseded, never as sent', () => {
    const mutation = String(SUPERSEDE_PENDING_GIREVE_RETRY);

    expect(mutation).toMatch(/status: "superseded"/);
    expect(mutation).not.toMatch(/"sent"/);
    expect(mutation).not.toMatch(/sentAt/);
  });

  // The supersede guard compares updatedAt with the start of a live push. A reschedule does
  // not change the payload, so it must not make the row look newer (SEC-S007 case b).
  it('reschedules without touching updatedAt', async () => {
    const mockOcpiGraphqlClient = {
      request: jest.fn().mockResolvedValue({
        update_GireveBroadcastRetryQueues: { affected_rows: 1 },
      }),
    };
    const outbox = new GireveBroadcastRetryOutbox(
      mockOcpiGraphqlClient as any,
      mockLogger as any,
    );
    const nextRetryAt = new Date(Date.now() + 600_000);

    await outbox.reschedule('row-1', 2, nextRetryAt, 'timeout');

    const [mutation, variables] = mockOcpiGraphqlClient.request.mock.calls[0];
    expect(mutation).toBe(RESCHEDULE_GIREVE_RETRY);
    expect(String(mutation)).not.toMatch(/updatedAt/);
    expect(variables).toEqual({
      id: 'row-1',
      attemptCount: 2,
      nextRetryAt,
      lastError: 'timeout',
    });
  });

  // SEC-S007 case (a): push A is slow, push B starts later and succeeds (its supersede runs),
  // then A fails. A's older payload must not be queued, or it is replayed over B.
  describe('failure of a push overtaken by a newer success', () => {
    const key = {
      partnerTenantPartnerId: 7,
      moduleId: ModuleId.Sessions,
      resourceType: 'session' as const,
      resourceId: 'FR*ZET*R004556',
    };
    const failure = (pushStartedAt: Date) => ({
      ...key,
      cpoCountryCode: 'FR',
      cpoPartyId: 'ZET',
      interfaceRole: InterfaceRole.RECEIVER,
      httpMethod: HttpMethod.Put,
      payload: { id: key.resourceId, status: 'ACTIVE' },
      lastError: 'timeout',
      pushStartedAt,
    });
    const setup = () => {
      const request = jest.fn((query: unknown) =>
        Promise.resolve(
          query === SUPERSEDE_PENDING_GIREVE_RETRY
            ? { update_GireveBroadcastRetryQueues: { affected_rows: 0 } }
            : { GireveBroadcastRetryQueues: [] },
        ),
      );
      const outbox = new GireveBroadcastRetryOutbox(
        { request } as any,
        mockLogger as any,
      );
      return { outbox, request };
    };
    // Relative to now: a success older than GIREVE_LAST_SUCCESS_TTL_MS is forgotten
    const base = Date.now();
    const t = (seconds: number) => new Date(base + seconds * 1000);

    it('does not queue a failure whose push started before the last success', async () => {
      const { outbox, request } = setup();
      await outbox.supersedePending(key, t(30)); // B started at +30 s, succeeded

      await outbox.upsertOnFailure(failure(t(0))); // A started at 0, failed after

      expect(request).toHaveBeenCalledTimes(1); // the supersede only, no find/insert
      expect(mockLogger.info).toHaveBeenCalledWith(
        'Gireve retry outbox: failed push not queued (a newer push already succeeded)',
        expect.objectContaining({ resourceId: key.resourceId }),
      );
    });

    it('queues a failure whose push started after the last success', async () => {
      const { outbox, request } = setup();
      await outbox.supersedePending(key, t(0));

      await outbox.upsertOnFailure(failure(t(30)));

      expect(request).toHaveBeenCalledWith(
        INSERT_GIREVE_RETRY_QUEUE,
        expect.objectContaining({ pushStartedAt: t(30) }),
      );
    });

    it('keeps the latest success when an older one is reported after it', async () => {
      const { outbox, request } = setup();
      await outbox.supersedePending(key, t(30));
      await outbox.supersedePending(key, t(10));

      await outbox.upsertOnFailure(failure(t(20)));

      expect(request).not.toHaveBeenCalledWith(
        INSERT_GIREVE_RETRY_QUEUE,
        expect.anything(),
      );
    });

    it('only compares pushes of the same resource', async () => {
      const { outbox, request } = setup();
      await outbox.supersedePending(
        { ...key, resourceId: 'FR*ZET*R000001' },
        t(30),
      );

      await outbox.upsertOnFailure(failure(t(0)));

      expect(request).toHaveBeenCalledWith(
        INSERT_GIREVE_RETRY_QUEUE,
        expect.anything(),
      );
    });

    it('forgets a success after GIREVE_LAST_SUCCESS_TTL_MS', async () => {
      jest.useFakeTimers({ now: t(30) });
      try {
        const { outbox, request } = setup();
        await outbox.supersedePending(key, t(30));
        jest.setSystemTime(
          new Date(t(31).getTime() + GIREVE_LAST_SUCCESS_TTL_MS),
        );
        // Another resource's success prunes the expired entry
        await outbox.supersedePending(
          { ...key, resourceId: 'other' },
          new Date(),
        );

        await outbox.upsertOnFailure(failure(t(0)));

        expect(request).toHaveBeenCalledWith(
          INSERT_GIREVE_RETRY_QUEUE,
          expect.anything(),
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
