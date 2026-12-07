// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { Container } from 'typedi';
import type { Logger } from 'tslog';
import { InterfaceRole } from '../../model/InterfaceRole';
import { ModuleId } from '../../model/ModuleId';
import { OcpiConfigToken } from '../../config/ocpi.types';
import { GireveBroadcastRetryOutbox } from '../GireveBroadcastRetryOutbox';
import {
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
    });

    expect(mockOcpiGraphqlClient.request).toHaveBeenCalledTimes(2);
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
    });

    expect(mockOcpiGraphqlClient.request).toHaveBeenCalledTimes(2);
    const updateCall = mockOcpiGraphqlClient.request.mock.calls[1];
    expect(updateCall[1]).toEqual(
      expect.objectContaining({
        id: 'existing-id',
        lastError: 'timeout',
        payload: { id: 'tariff-42', currency: 'EUR' },
      }),
    );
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
      now: expect.any(Date),
    });
    // A processing row is being replayed right now: markSent/reschedule settle it.
    expect(String(mutation)).toMatch(/status: \{ _eq: "pending" \}/);
    // A row written after the push started holds a newer failed push (e.g. COMPLETED)
    expect(String(mutation)).toMatch(/updatedAt: \{ _lte: \$pushStartedAt \}/);
  });

  // In an incident, a retired row must not look like a delivery.
  it('marks a superseded row as superseded, never as sent', () => {
    const mutation = String(SUPERSEDE_PENDING_GIREVE_RETRY);

    expect(mutation).toMatch(/status: "superseded"/);
    expect(mutation).not.toMatch(/"sent"/);
    expect(mutation).not.toMatch(/sentAt/);
  });

  // The supersede guard compares updatedAt with the start of a live push: a reschedule must
  // record when it wrote the row, not the (future) nextRetryAt.
  it('reschedules with updatedAt set to now, not to nextRetryAt', async () => {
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

    const before = Date.now();
    await outbox.reschedule('row-1', 2, nextRetryAt, 'timeout');

    const [mutation, variables] = mockOcpiGraphqlClient.request.mock.calls[0];
    expect(mutation).toBe(RESCHEDULE_GIREVE_RETRY);
    expect(String(mutation)).toMatch(/updatedAt: \$now/);
    expect(variables.nextRetryAt).toBe(nextRetryAt);
    expect(variables.now.getTime()).toBeGreaterThanOrEqual(before);
    expect(variables.now.getTime()).toBeLessThanOrEqual(Date.now());
  });
});
