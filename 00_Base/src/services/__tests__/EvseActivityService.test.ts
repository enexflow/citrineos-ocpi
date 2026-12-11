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
  lastEndedTransactions: [{ evseId: 5, endTime: ENDED_AT }],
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

describe('EvseActivityService.findBlockedConnectorIds', () => {
  let request: jest.Mock;
  let logger: Logger<any>;
  let service: EvseActivityService;

  beforeEach(() => {
    request = jest.fn();
    logger = new Logger({ type: 'hidden' });
    service = new EvseActivityService(logger, { request } as never);
  });

  it('blocked when nothing but Occupied was reported since the last transaction ended', async () => {
    request.mockResolvedValue({ StatusNotifications: [] });

    const blocked = await service.findBlockedConnectorIds([station()]);

    expect(blocked).toEqual(new Set([11]));
    // StatusNotifications holds the OCPP numbers, not the DB ids
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]).toEqual({
      stationId: '24BZ4404C',
      evseId: 1,
      connectorId: 1,
      since: ENDED_AT,
    });
  });

  it('not blocked when the cable was unplugged since (new car, transaction about to start)', async () => {
    request.mockResolvedValue({ StatusNotifications: [{ id: 99 }] });

    expect(await service.findBlockedConnectorIds([station()])).toEqual(
      new Set(),
    );
  });

  it('no lookup while a transaction runs on the EVSE (CHARGING)', async () => {
    const blocked = await service.findBlockedConnectorIds([
      station({ activeTransactions: [{ evseId: 5 }] }),
    ]);

    expect(blocked.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('no lookup for an EVSE that never had a transaction', async () => {
    const blocked = await service.findBlockedConnectorIds([
      station({ lastEndedTransactions: [] }),
    ]);

    expect(blocked.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('no lookup for a connector that is not Occupied', async () => {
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

  it('checks every candidate connector of every station', async () => {
    request.mockImplementation(async (_q: string, v: { stationId: string }) =>
      v.stationId === 'OTHER'
        ? { StatusNotifications: [] }
        : { StatusNotifications: [{ id: 1 }] },
    );
    const other = station({
      id: 'OTHER',
      lastEndedTransactions: [{ evseId: 7, endTime: ENDED_AT }],
      evses: [
        {
          id: 7,
          evseTypeId: 1,
          connectors: [{ id: 71, evseTypeConnectorId: 2, status: 'Occupied' }],
        },
      ],
    });

    const blocked = await service.findBlockedConnectorIds([station(), other]);

    expect(request).toHaveBeenCalledTimes(2);
    expect(blocked).toEqual(new Set([71]));
  });
});
