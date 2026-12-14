// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * BLOCKED = a car Occupied without a transaction for more than 2 minutes:
 * still plugged in after its charge, or a transaction that never started.
 * OCPP 2.0.1 also reports Occupied for a car plugged in a few seconds before
 * its transaction starts: the station history (StatusNotifications) says how
 * long the car has been there.
 */

// @zetra/citrineos-base is ESM-only and Jest's CJS runtime cannot parse it
// (see LocationMapper.test.ts): stub the enum the service reads.
jest.mock('@zetra/citrineos-base', () => ({
  ConnectorStatusEnum: { Available: 'Available', Occupied: 'Occupied' },
}));
jest.mock('../../graphql/OcpiGraphqlClient', () => ({
  OcpiGraphqlClient: class {},
}));

import { Logger } from 'tslog';
import type { StationActivityInput } from '../EvseActivityService';
import {
  EvseActivityService,
  PLUGGED_IN_BLOCKED_AFTER_MS,
} from '../EvseActivityService';

const NOW = new Date('2026-12-10T14:30:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;

// Meursault-like station: EVSE 5 (OCPP evse 1) and EVSE 6 (OCPP evse 2), one
// connector each; DB ids differ from the OCPP numbers on purpose
const station = (
  overrides: Partial<StationActivityInput> = {},
  connectorStatus = 'Occupied',
): StationActivityInput => ({
  id: '24BZ4404C',
  activeTransactions: [],
  evses: [
    {
      id: 5,
      evseTypeId: 1,
      connectors: [{ id: 11, evseTypeConnectorId: 1, status: connectorStatus }],
    },
    {
      id: 6,
      evseTypeId: 2,
      connectors: [{ id: 21, evseTypeConnectorId: 1, status: 'Available' }],
    },
  ],
  ...overrides,
});

type Report = { connectorStatus: string; createdAt: string };

describe('EvseActivityService.findBlockedConnectors', () => {
  let request: jest.Mock;
  let logger: Logger<any>;
  let service: EvseActivityService;
  // newest first, as the query orders them
  let history: Report[];

  beforeEach(() => {
    history = [];
    request = jest.fn(async (query: string) => {
      if (query.includes('GetConnectorRecentStatuses'))
        return { StatusNotifications: history };
      throw new Error(`unexpected query ${query}`);
    });
    logger = new Logger({ type: 'hidden' });
    service = new EvseActivityService(logger, { request } as never);
  });

  it('BLOCKED: plugged in for more than 2 minutes without a transaction', async () => {
    // the charge ended a while ago; the station repeats Occupied every 15 min
    history = [
      { connectorStatus: 'Occupied', createdAt: ago(5 * MIN) },
      { connectorStatus: 'Occupied', createdAt: ago(20 * MIN) },
      { connectorStatus: 'Occupied', createdAt: ago(55 * MIN) },
      { connectorStatus: 'Available', createdAt: ago(60 * MIN) },
    ];

    const result = await service.findBlockedConnectors([station()], NOW);

    expect(result.ids).toEqual(new Set([11]));
    expect(result.recheckAt).toBeUndefined();
    // asked with the OCPP numbers, not the DB ids
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining('GetConnectorRecentStatuses'),
      { stationId: '24BZ4404C', evseId: 1, connectorId: 1, limit: 20 },
    );
  });

  it('not yet BLOCKED: plugged in 10 s ago, rechecked when the 2 minutes are up', async () => {
    history = [
      { connectorStatus: 'Occupied', createdAt: ago(10_000) },
      { connectorStatus: 'Available', createdAt: ago(30 * MIN) },
    ];

    const result = await service.findBlockedConnectors([station()], NOW);

    expect(result.ids).toEqual(new Set());
    expect(result.recheckAt).toEqual(
      new Date(NOW.getTime() - 10_000 + PLUGGED_IN_BLOCKED_AFTER_MS),
    );
  });

  it('counts from the plug-in, not from the last repeated Occupied', async () => {
    history = [
      { connectorStatus: 'Occupied', createdAt: ago(30_000) },
      { connectorStatus: 'Occupied', createdAt: ago(3 * MIN) },
      { connectorStatus: 'Available', createdAt: ago(4 * MIN) },
    ];

    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set([11]),
    );
  });

  it('a car plugged in after an unplug starts the count again', async () => {
    history = [
      { connectorStatus: 'Occupied', createdAt: ago(30_000) },
      { connectorStatus: 'Available', createdAt: ago(MIN) },
      { connectorStatus: 'Occupied', createdAt: ago(90 * MIN) },
    ];

    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set(),
    );
  });

  it('all reports Occupied: plugged in at least since the oldest one', async () => {
    history = Array.from({ length: 20 }, (_, i) => ({
      connectorStatus: 'Occupied',
      createdAt: ago((i + 1) * 15 * MIN),
    }));

    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set([11]),
    );
  });

  it('exactly 2 minutes: BLOCKED', async () => {
    history = [
      {
        connectorStatus: 'Occupied',
        createdAt: ago(PLUGGED_IN_BLOCKED_AFTER_MS),
      },
    ];

    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set([11]),
    );
  });

  it('no lookup for an EVSE with an active transaction (CHARGING)', async () => {
    const result = await service.findBlockedConnectorIds(
      [station({ activeTransactions: [{ evseId: 5 }] })],
      NOW,
    );

    expect(result).toEqual(new Set());
    expect(request).not.toHaveBeenCalled();
  });

  it('no lookup when no connector is Occupied', async () => {
    const result = await service.findBlockedConnectorIds(
      [station({}, 'Available')],
      NOW,
    );

    expect(result).toEqual(new Set());
    expect(request).not.toHaveBeenCalled();
  });

  it('not BLOCKED when the history does not show it Occupied', async () => {
    history = [{ connectorStatus: 'Available', createdAt: ago(5 * MIN) }];

    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set(),
    );

    history = [];
    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set(),
    );
  });

  it('not BLOCKED when the lookup fails (AVAILABLE, as before the check)', async () => {
    request.mockRejectedValue(new Error('hasura down'));
    const warn = jest.spyOn(logger, 'warn');

    expect(await service.findBlockedConnectorIds([station()], NOW)).toEqual(
      new Set(),
    );
    expect(warn).toHaveBeenCalled();
  });

  it('several stations: one lookup per candidate connector, earliest recheck', async () => {
    request.mockImplementation(
      async (_query: string, vars: { stationId: string }) => ({
        StatusNotifications:
          vars.stationId === 'A'
            ? [{ connectorStatus: 'Occupied', createdAt: ago(10 * MIN) }]
            : vars.stationId === 'B'
              ? [{ connectorStatus: 'Occupied', createdAt: ago(60_000) }]
              : [{ connectorStatus: 'Occupied', createdAt: ago(30_000) }],
      }),
    );

    const result = await service.findBlockedConnectors(
      [station({ id: 'A' }), station({ id: 'B' }), station({ id: 'C' })],
      NOW,
    );

    expect(request).toHaveBeenCalledTimes(3);
    // all three stations use connector 11: only A has passed 2 minutes
    expect(result.ids).toEqual(new Set([11]));
    // B is due first (plugged in 60 s ago)
    expect(result.recheckAt).toEqual(new Date(NOW.getTime() + MIN));
  });
});
