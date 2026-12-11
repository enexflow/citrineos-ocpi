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

import type { ConnectorDto } from '@zetra/citrineos-base';
import { EvseMapper } from '../LocationMapper';
import { EvseStatus } from '../../model/EvseStatus';

const connector = (status: string, id = 11): ConnectorDto =>
  ({ id, evseId: 5, status }) as unknown as ConnectorDto;

/** Status of EVSE 5 with one connector, as the Locations push computes it. */
const evseStatus = (
  status: string,
  activeTransactions: Array<{ evseId: number; connectorId: number | null }>,
): EvseStatus => {
  const station = { activeTransactions };
  return EvseMapper.mapEvseStatusFromConnectors(
    [connector(status)],
    EvseMapper.activeTransactionConnectorIds(station),
    EvseMapper.activeTransactionEvseIds(station).has(5),
  );
};

// TransactionEvent.evse.connectorId is optional in 2.0.1: connectorId null
const running = [{ evseId: 5, connectorId: null }];
const none: typeof running = [];

describe('EvseMapper EVSE status, OCPP 2.0.1', () => {
  it('Occupied before Started: AVAILABLE, then CHARGING once the transaction exists', () => {
    expect(evseStatus('Occupied', none)).toBe(EvseStatus.AVAILABLE);
    expect(evseStatus('Occupied', running)).toBe(EvseStatus.CHARGING);
  });

  it('Started before Occupied: CHARGING while the connector still reports Available', () => {
    expect(evseStatus('Available', running)).toBe(EvseStatus.CHARGING);
  });

  it('Ended with the cable still plugged: AVAILABLE', () => {
    expect(evseStatus('Occupied', none)).toBe(EvseStatus.AVAILABLE);
  });

  it('unplugged: AVAILABLE', () => {
    expect(evseStatus('Available', none)).toBe(EvseStatus.AVAILABLE);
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
    expect(EvseMapper.mapEvseStatusFromConnectors([], undefined, true)).toBe(
      EvseStatus.UNKNOWN,
    );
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
