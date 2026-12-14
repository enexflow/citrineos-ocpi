// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * BLOCKED = a car still plugged in after its charge. OCPP 2.0.1 reports
 * Occupied both then and when a car is plugged in before its transaction
 * starts: the station history (StatusNotifications) tells them apart.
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
import { EvseActivityService } from '../EvseActivityService';

const ENDED_AT = '2026-12-10T14:30:00+00:00';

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

const isLastEndedQuery = (query: string) =>
  query.includes('GetEvseLastEndedTransaction');
const isStatusHistoryQuery = (query: string) =>
  query.includes('GetConnectorStatusChangeSince');

describe('EvseActivityService.findBlockedConnectorIds', () => {
  let request: jest.Mock;
  let logger: Logger<any>;
  let service: EvseActivityService;
  // DB state: last end of each EVSE, and whether a connector reported
  // anything but Occupied since
  let lastEndedAt: string | null;
  let changedSince: boolean;

  beforeEach(() => {
    lastEndedAt = ENDED_AT;
    changedSince = false;
    request = jest.fn(async (query: string) => {
      if (isLastEndedQuery(query)) {
        return {
          Transactions: lastEndedAt ? [{ endTime: lastEndedAt }] : [],
        };
      }
      if (isStatusHistoryQuery(query)) {
        return { StatusNotifications: changedSince ? [{ id: 99 }] : [] };
      }
      throw new Error(`unexpected query ${query}`);
    });
    logger = new Logger({ type: 'hidden' });
    service = new EvseActivityService(logger, { request } as never);
  });

  const calls = (match: (q: string) => boolean) =>
    request.mock.calls.filter(([q]) => match(q)).map(([, v]) => v);

  it('blocked when nothing but Occupied was reported since the last transaction ended', async () => {
    const blocked = await service.findBlockedConnectorIds([station()]);

    expect(blocked).toEqual(new Set([11]));
    // the last transaction of that EVSE, by its DB id
    expect(calls(isLastEndedQuery)).toEqual([
      { stationId: '24BZ4404C', evseId: 5 },
    ]);
    // StatusNotifications holds the OCPP numbers, not the DB ids
    expect(calls(isStatusHistoryQuery)).toEqual([
      { stationId: '24BZ4404C', evseId: 1, connectorId: 1, since: ENDED_AT },
    ]);
  });

  it('not blocked when the cable was unplugged since (new car, transaction about to start)', async () => {
    changedSince = true;

    expect(await service.findBlockedConnectorIds([station()])).toEqual(
      new Set(),
    );
  });

  it('not blocked, and no history lookup, for an EVSE that never had a transaction', async () => {
    lastEndedAt = null;

    expect(await service.findBlockedConnectorIds([station()])).toEqual(
      new Set(),
    );
    expect(calls(isStatusHistoryQuery)).toEqual([]);
  });

  it('no lookup at all while a transaction runs on the EVSE (CHARGING)', async () => {
    const blocked = await service.findBlockedConnectorIds([
      station({ activeTransactions: [{ evseId: 5 }] }),
    ]);

    expect(blocked.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('no lookup at all when no connector is Occupied', async () => {
    const blocked = await service.findBlockedConnectorIds([
      station({}, 'Available'),
    ]);

    expect(blocked.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('a failed lookup is not BLOCKED, and is logged', async () => {
    const warn = jest.spyOn(logger, 'warn');
    request.mockRejectedValue(new Error('hasura down'));

    expect(await service.findBlockedConnectorIds([station()])).toEqual(
      new Set(),
    );
    expect(warn).toHaveBeenCalled();
  });

  it('checks every candidate EVSE of every station', async () => {
    request.mockImplementation(
      async (query: string, v: { stationId: string }) => {
        if (isLastEndedQuery(query)) {
          return { Transactions: [{ endTime: ENDED_AT }] };
        }
        return {
          StatusNotifications: v.stationId === 'OTHER' ? [] : [{ id: 1 }],
        };
      },
    );
    const other = station({
      id: 'OTHER',
      evses: [
        {
          id: 7,
          evseTypeId: 1,
          connectors: [{ id: 71, evseTypeConnectorId: 2, status: 'Occupied' }],
        },
      ],
    });

    const blocked = await service.findBlockedConnectorIds([station(), other]);

    expect(calls(isLastEndedQuery)).toHaveLength(2);
    expect(blocked).toEqual(new Set([71]));
  });
});
