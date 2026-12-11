// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * EVSE status pushed to partners, from its connectors and its transactions.
 * OCPP 2.0.1 reports Occupied (not Charging) whether a car charges or a cable
 * is merely plugged in: only an active transaction tells the two apart.
 */

// @zetra/citrineos-base is ESM-only and Jest's CJS runtime cannot parse it
// (see LocationMapper.test.ts): stub the enum the status mapping reads.
jest.mock('@zetra/citrineos-base', () => ({
  ConnectorStatusEnum: Object.fromEntries(
    [
      'Available',
      'Occupied',
      'Preparing',
      'Charging',
      'SuspendedEVSE',
      'SuspendedEV',
      'Finishing',
      'Reserved',
      'Unavailable',
      'Faulted',
      'Unknown',
    ].map((v) => [v, v]),
  ),
}));

import type {
  ChargingStationDto,
  ConnectorDto,
  EvseDto,
} from '@zetra/citrineos-base';
import { Logger } from 'tslog';
import { Container } from 'typedi';
import { ConnectorMapper, EvseMapper } from '../LocationMapper';
import { EvseStatus } from '../../model/EvseStatus';

const connector = (status: string, id = 11): ConnectorDto =>
  ({ id, evseId: 5, status }) as unknown as ConnectorDto;

/** Status of EVSE 5 with one connector (DB id 11), as the Locations push computes it. */
const evseStatus = (
  status: string,
  activeTransactions: Array<{ evseId: number; connectorId: number | null }>,
  blockedConnectorIds?: ReadonlySet<number>,
): EvseStatus => {
  const station = { activeTransactions };
  return EvseMapper.mapEvseStatusFromConnectors(
    [connector(status)],
    EvseMapper.activeTransactionConnectorIds(station),
    EvseMapper.evseActivity(station, 5, blockedConnectorIds),
  );
};

// TransactionEvent.evse.connectorId is optional in 2.0.1: connectorId null
const running = [{ evseId: 5, connectorId: null }];
const none: typeof running = [];
// connector 11 Occupied without a break since the EVSE's last transaction ended
const stillPluggedIn = new Set([11]);

describe('EvseMapper EVSE status, OCPP 2.0.1', () => {
  it('Occupied before Started: AVAILABLE, then CHARGING once the transaction exists', () => {
    expect(evseStatus('Occupied', none)).toBe(EvseStatus.AVAILABLE);
    expect(evseStatus('Occupied', running)).toBe(EvseStatus.CHARGING);
  });

  it('Started before Occupied: AVAILABLE until the car is reported, then CHARGING', () => {
    expect(evseStatus('Available', running)).toBe(EvseStatus.AVAILABLE);
    expect(evseStatus('Occupied', running)).toBe(EvseStatus.CHARGING);
  });

  it('Ended with the cable still plugged: BLOCKED', () => {
    expect(evseStatus('Occupied', none, stillPluggedIn)).toBe(
      EvseStatus.BLOCKED,
    );
  });

  it('plugged in after an unplug, transaction not started yet: AVAILABLE', () => {
    expect(evseStatus('Occupied', none, new Set())).toBe(EvseStatus.AVAILABLE);
  });

  it('unplugged: AVAILABLE', () => {
    expect(evseStatus('Available', none, stillPluggedIn)).toBe(
      EvseStatus.AVAILABLE,
    );
  });

  it('a transaction the station never closed does not pin an idle EVSE to CHARGING', () => {
    expect(evseStatus('Available', running)).toBe(EvseStatus.AVAILABLE);
  });

  it('an active transaction wins over a blocked connector', () => {
    expect(evseStatus('Occupied', running, stillPluggedIn)).toBe(
      EvseStatus.CHARGING,
    );
  });

  it('a transaction on another EVSE of the station does not count', () => {
    expect(evseStatus('Occupied', [{ evseId: 6, connectorId: null }])).toBe(
      EvseStatus.AVAILABLE,
    );
  });

  it('still honours a transaction known by its connector only', () => {
    expect(
      EvseMapper.mapEvseStatusFromConnectors(
        [connector('Occupied')],
        new Set([11]),
      ),
    ).toBe(EvseStatus.CHARGING);
  });
});

describe('EvseMapper EVSE status, OCPP 1.6 unchanged', () => {
  it.each([
    'Charging',
    'Preparing',
    'Finishing',
    'SuspendedEV',
    'SuspendedEVSE',
  ])('%s: CHARGING without looking at transactions', (status) => {
    expect(evseStatus(status, none)).toBe(EvseStatus.CHARGING);
  });

  it.each([
    ['Available', EvseStatus.AVAILABLE],
    ['Reserved', EvseStatus.RESERVED],
    ['Unavailable', EvseStatus.INOPERATIVE],
    ['Faulted', EvseStatus.OUTOFORDER],
  ])('%s without transaction: %s', (status, expected) => {
    expect(evseStatus(status, none)).toBe(expected);
  });

  it('no connector: UNKNOWN, even with a transaction', () => {
    expect(
      EvseMapper.mapEvseStatusFromConnectors([], undefined, {
        hasActiveTransaction: true,
      }),
    ).toBe(EvseStatus.UNKNOWN);
  });
});

// GET /locations, /locations/:id, /locations/:id/:evse_uid (Gireve pulls)
describe('EvseMapper.fromGraphql EVSE status', () => {
  beforeEach(() => {
    Container.set(Logger, new Logger({ type: 'hidden' }));
    // connector details are not under test: keep every connector
    jest
      .spyOn(ConnectorMapper, 'fromGraphql')
      .mockImplementation((c: ConnectorDto) => ({ id: String(c.id) }) as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const evse = (connectorStatus: string, ocpiStatus: string | null = null) =>
    ({
      id: 5,
      evseTypeId: 1,
      ocpiStatus,
      connectors: [connector(connectorStatus)],
    }) as unknown as EvseDto;
  const station = (activeTransactions: unknown[]) =>
    ({ id: 'ST1', activeTransactions }) as unknown as ChargingStationDto;

  it('CHARGING while a 2.0.1 transaction runs on the EVSE', () => {
    expect(
      EvseMapper.fromGraphql(station(running), evse('Occupied'))?.status,
    ).toBe(EvseStatus.CHARGING);
  });

  it('BLOCKED for a car still plugged in after its charge', () => {
    expect(
      EvseMapper.fromGraphql(station([]), evse('Occupied'), stillPluggedIn)
        ?.status,
    ).toBe(EvseStatus.BLOCKED);
  });

  it('AVAILABLE for Occupied without transaction nor blocked connector', () => {
    expect(EvseMapper.fromGraphql(station([]), evse('Occupied'))?.status).toBe(
      EvseStatus.AVAILABLE,
    );
  });

  it('REMOVED / PLANNED still win', () => {
    expect(
      EvseMapper.fromGraphql(station(running), evse('Occupied', 'REMOVED'))
        ?.status,
    ).toBe(EvseStatus.REMOVED);
  });
});

describe('EvseMapper.activeTransactionEvseIds', () => {
  it('collects the EVSEs of the active transactions, skipping those without one', () => {
    expect(
      EvseMapper.activeTransactionEvseIds({
        activeTransactions: [{ evseId: 5 }, { evseId: null }, { evseId: 6 }],
      }),
    ).toEqual(new Set([5, 6]));
  });

  it('is empty without active transactions', () => {
    expect(EvseMapper.activeTransactionEvseIds({}).size).toBe(0);
  });
});
