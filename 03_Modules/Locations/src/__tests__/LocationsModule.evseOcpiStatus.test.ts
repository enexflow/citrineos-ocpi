// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Hiding an EVSE from OCPI with Evses.ocpiStatus (REMOVED, or PLANNED for one
 * not live yet) on the Locations push paths:
 *  - an ocpiStatus change is pushed as an EVSE status PATCH (REMOVED / PLANNED
 *    as is, back to null = the status computed from the connectors);
 *  - while it is set, connector status and tariff changes must not push a
 *    computed status that would bring the EVSE back at partners.
 */

import 'reflect-metadata';

jest.mock('../module/LocationsModuleApi.js', () => ({
  LocationsModuleApi: class LocationsModuleApiStub {},
}));

jest.mock('@citrineos/ocpi-base', () => {
  const { Token: TypediToken } = require('typedi');

  // handlers are called directly here, so the decorator is a no-op
  const AsDtoEventHandler = () =>
    function (
      _target: object,
      _propertyKey: string,
      descriptor: PropertyDescriptor,
    ): PropertyDescriptor {
      return descriptor;
    };

  class AbstractDtoModule {
    protected _logger: unknown;
    constructor(
      _config: unknown,
      receiver: { module?: unknown },
      logger?: unknown,
    ) {
      this._logger = logger;
      receiver.module = this;
    }
  }

  class RabbitMqDtoReceiver {
    module: unknown;
  }

  return {
    AbstractDtoModule,
    AsDtoEventHandler,
    DtoEventType: { INSERT: 'INSERT', UPDATE: 'UPDATE', DELETE: 'DELETE' },
    DtoEventObjectType: {
      Location: 'Location',
      ChargingStation: 'ChargingStation',
      Evse: 'Evse',
      Connector: 'Connector',
      ConnectorTariff: 'ConnectorTariff',
      Transaction: 'Transaction',
    },
    // stand-in for the real mapping (EvseMapper.status.test.ts): CHARGING if
    // a connector charges, or is Occupied with a transaction on the EVSE;
    // BLOCKED if Occupied after the charge; else AVAILABLE
    EvseMapper: {
      activeTransactionConnectorIds: jest.fn(() => new Set<number>()),
      evseActivity: jest.fn(
        (
          s: { activeTransactions?: Array<{ evseId?: number | null }> },
          evseDbId: number,
          blockedConnectorIds?: ReadonlySet<number>,
        ) => ({
          hasActiveTransaction:
            s.activeTransactions?.some((t) => t.evseId === evseDbId) ?? false,
          blockedConnectorIds,
        }),
      ),
      mapEvseStatusFromConnectors: jest.fn(
        (
          connectors: Array<{ id: number; status: string }>,
          _activeTransactionConnectorIds?: unknown,
          activity: {
            hasActiveTransaction?: boolean;
            blockedConnectorIds?: ReadonlySet<number>;
          } = {},
        ) => {
          const occupied = connectors.filter((c) => c.status === 'Occupied');
          if (
            connectors.some((c) => c.status === 'Charging') ||
            (activity.hasActiveTransaction && occupied.length > 0)
          )
            return 'CHARGING';
          if (occupied.some((c) => activity.blockedConnectorIds?.has(c.id)))
            return 'BLOCKED';
          return 'AVAILABLE';
        },
      ),
    },
    // nothing blocked unless a test says so
    EvseActivityService: class {
      findBlockedConnectorIds = jest.fn(async () => new Set<number>());
    },
    // no queue needed here: handlers are awaited one by one
    EvseStatusPushState: class {
      runExclusive<T>(_key: string, task: () => Promise<T>): Promise<T> {
        return task();
      }
    },
    // stand-in for the real one: the linked Tariff's ocpiTariffId
    ConnectorMapper: {
      publishedTariffIds: (
        _connectorId: unknown,
        links?: Array<{ Tariff?: { ocpiTariffId?: string | null } | null }>,
      ) =>
        links?.flatMap((l) =>
          l.Tariff?.ocpiTariffId ? [l.Tariff.ocpiTariffId] : [],
        ),
    },
    GET_CHARGING_STATION_BY_ID_QUERY: 'GET_CHARGING_STATION_BY_ID_QUERY',
    GET_OWN_CONNECTOR_FOR_TARIFF_BROADCAST_QUERY:
      'GET_OWN_CONNECTOR_FOR_TARIFF_BROADCAST_QUERY',
    GET_TRANSACTION_EVSE_QUERY: 'GET_TRANSACTION_EVSE_QUERY',
    LocationsBroadcaster: class {},
    OcpiConfigToken: new TypediToken('ocpi.config'),
    OcpiGraphqlClient: class {},
    OcpiModule: class {},
    OWN_LOCATION_OCPI_ID: (location: { id?: number; ocpiId?: string | null }) =>
      location.ocpiId ?? String(location.id),
    RabbitMqDtoReceiver,
    logDbBroadcast: jest.fn(),
  };
});

import type { IDtoEvent, OcpiConfig } from '@citrineos/ocpi-base';
import {
  EvseActivityService,
  EvseMapper,
  EvseStatusPushState,
} from '@citrineos/ocpi-base';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { LocationsModule } from '../index.js';

const tenant = { id: 1, countryCode: 'FR', partyId: 'ZET' };
const STALE_UPDATED_AT = '2026-01-01T00:00:00Z';

// EVSE 5 (uid ST1::1) has a Charging connector, so its computed status is
// CHARGING; EVSE 6 belongs to the same station and must not be mixed in
const station = (evse5OcpiStatus: string | null = null) => ({
  id: 'ST1',
  locationId: 42,
  evses: [
    { id: 5, stationId: 'ST1', evseTypeId: 1, ocpiStatus: evse5OcpiStatus },
    { id: 6, stationId: 'ST1', evseTypeId: 2, ocpiStatus: null },
  ],
  connectors: [
    { id: 11, evseId: 5, status: 'Charging' },
    { id: 12, evseId: 5, status: 'Available' },
    { id: 21, evseId: 6, status: 'Available' },
  ],
  activeTransactions: [],
});

function makeEvent(
  objectType: string,
  payload: object,
  isStatusChanged?: boolean,
): IDtoEvent<any> {
  return {
    _eventId: 'e1',
    _context: { eventType: 'UPDATE', objectType } as any,
    _payload: payload,
    ...(isStatusChanged !== undefined && { isStatusChanged }),
  };
}

describe('LocationsModule EVSE ocpiStatus', () => {
  let mod: LocationsModule;
  let request: jest.Mock;
  let broadcaster: {
    broadcastPatchEvseStatus: jest.Mock;
    broadcastPatchConnectorTariffs: jest.Mock;
    broadcastPatchConnectorTariffsGireve: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    request = jest.fn();
    broadcaster = {
      broadcastPatchEvseStatus: jest.fn().mockResolvedValue(undefined),
      broadcastPatchConnectorTariffs: jest.fn().mockResolvedValue(undefined),
      broadcastPatchConnectorTariffsGireve: jest
        .fn()
        .mockResolvedValue(undefined),
    };
    mod = new LocationsModule(
      {} as OcpiConfig,
      new Logger<ILogObj>({ type: 'hidden' }),
      broadcaster as never,
      { request } as never,
      new EvseStatusPushState(),
      new EvseActivityService({} as never, { request } as never),
    );
  });

  describe('handleEvseUpdate (ocpiStatus change -> EVSE status PATCH)', () => {
    // EvseNotify UPDATE payload: required fields + changed columns only
    const evseEvent = (changed: object) =>
      makeEvent('Evse', {
        id: 5,
        tenantId: 1,
        stationId: 'ST1',
        ocpiUid: null,
        updatedAt: STALE_UPDATED_AT,
        tenant,
        disableOCPI: false,
        ...changed,
      });

    const patchCall = () => {
      expect(broadcaster.broadcastPatchEvseStatus).toHaveBeenCalledTimes(1);
      const [t, evse, lastUpdated, locationOcpiId, status] =
        broadcaster.broadcastPatchEvseStatus.mock.calls[0];
      return { t, evse, lastUpdated, locationOcpiId, status };
    };

    it('PATCHes REMOVED, not the status computed from its Charging connector', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [station('REMOVED')] });

      await mod.handleEvseUpdate(evseEvent({ ocpiStatus: 'REMOVED' }));

      expect(request).toHaveBeenCalledWith('GET_CHARGING_STATION_BY_ID_QUERY', {
        id: 'ST1',
      });
      const { t, evse, locationOcpiId, status } = patchCall();
      expect(status).toBe('REMOVED');
      expect(t).toBe(tenant);
      // the station row's EVSE, which carries the evseTypeId of the OCPI uid
      expect(evse).toMatchObject({ id: 5, stationId: 'ST1', evseTypeId: 1 });
      // no ocpiId on the location: published under its row id
      expect(locationOcpiId).toBe('42');
      expect(EvseMapper.mapEvseStatusFromConnectors).not.toHaveBeenCalled();
    });

    it('PATCHes PLANNED as is', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [station('PLANNED')] });

      await mod.handleEvseUpdate(evseEvent({ ocpiStatus: 'PLANNED' }));

      expect(patchCall().status).toBe('PLANNED');
    });

    it('back to null: PATCHes the status computed from this EVSE connectors only', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [station(null)] });

      await mod.handleEvseUpdate(evseEvent({ ocpiStatus: null }));

      expect(patchCall().status).toBe('CHARGING');
      const [connectors] = (EvseMapper.mapEvseStatusFromConnectors as jest.Mock)
        .mock.calls[0];
      expect(connectors.map((c: { id: number }) => c.id)).toEqual([11, 12]);
    });

    it('uses a fresh last_updated, not the stale Evses.updatedAt', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [station('REMOVED')] });
      const before = Date.now();

      await mod.handleEvseUpdate(evseEvent({ ocpiStatus: 'REMOVED' }));

      const { lastUpdated } = patchCall();
      expect(lastUpdated).toBeInstanceOf(Date);
      expect(lastUpdated.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('ignores EVSE updates that do not change ocpiStatus', async () => {
      await mod.handleEvseUpdate(evseEvent({ physicalReference: 'A1' }));

      expect(request).not.toHaveBeenCalled();
      expect(broadcaster.broadcastPatchEvseStatus).not.toHaveBeenCalled();
    });

    it('skips when the whole location is OCPI-disabled (disable-location-ocpi PATCHes itself)', async () => {
      await mod.handleEvseUpdate(
        evseEvent({ ocpiStatus: 'REMOVED', disableOCPI: true }),
      );

      expect(request).not.toHaveBeenCalled();
      expect(broadcaster.broadcastPatchEvseStatus).not.toHaveBeenCalled();
    });

    it('skips partner-owned EVSEs', async () => {
      await mod.handleEvseUpdate(
        evseEvent({ ocpiStatus: 'REMOVED', ownerTenantPartner: { id: 7 } }),
      );
      await mod.handleEvseUpdate(
        evseEvent({ ocpiStatus: 'REMOVED', ocpiUid: 'PARTNER-EVSE' }),
      );

      expect(request).not.toHaveBeenCalled();
      expect(broadcaster.broadcastPatchEvseStatus).not.toHaveBeenCalled();
    });

    it('does not PATCH when the EVSE is not on the station', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [station()] });

      await mod.handleEvseUpdate(evseEvent({ id: 99, ocpiStatus: 'REMOVED' }));

      expect(broadcaster.broadcastPatchEvseStatus).not.toHaveBeenCalled();
    });

    it('does not PATCH when the station is not found', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [] });

      await mod.handleEvseUpdate(evseEvent({ ocpiStatus: 'REMOVED' }));

      expect(broadcaster.broadcastPatchEvseStatus).not.toHaveBeenCalled();
    });
  });

  describe('handleConnectorUpdate (connector status -> EVSE status PATCH)', () => {
    const statusEvent = () =>
      makeEvent(
        'Connector',
        {
          id: 11,
          stationId: 'ST1',
          evseId: 5,
          status: 'Charging',
          updatedAt: '2026-11-18T10:00:00Z',
          tenant,
          disableOCPI: false,
        },
        true,
      );

    it.each(['REMOVED', 'PLANNED'])(
      'does not PATCH a computed status over an EVSE with ocpiStatus %s',
      async (ocpiStatus) => {
        request.mockResolvedValueOnce({
          ChargingStations: [station(ocpiStatus)],
        });

        await mod.handleConnectorUpdate(statusEvent());

        expect(broadcaster.broadcastPatchEvseStatus).not.toHaveBeenCalled();
      },
    );

    it('PATCHes the computed status when the EVSE has no ocpiStatus', async () => {
      request.mockResolvedValueOnce({ ChargingStations: [station(null)] });

      await mod.handleConnectorUpdate(statusEvent());

      expect(broadcaster.broadcastPatchEvseStatus).toHaveBeenCalledTimes(1);
      expect(broadcaster.broadcastPatchEvseStatus.mock.calls[0][4]).toBe(
        'CHARGING',
      );
    });
  });

  describe('handleConnectorTariffChange (tariff PATCHes)', () => {
    const tariffEvent = (): IDtoEvent<any> => ({
      _eventId: 'e2',
      _context: { eventType: 'UPDATE', objectType: 'ConnectorTariff' } as any,
      _payload: {
        connectorId: 11,
        tenantId: 1,
        tenantPartnerId: null,
        updatedAt: '2026-11-18T10:00:00Z',
        tenant,
      },
    });

    const row = (ocpiStatus: string | null) => ({
      Connectors_by_pk: {
        id: 11,
        evseId: 5,
        stationId: 'ST1',
        updatedAt: '2026-11-18T10:00:00Z',
        tariffs: [{ tariffOcpiId: 'T1', Tariff: { ocpiTariffId: 'T1' } }],
        ChargingStation: {
          locationId: 42,
          Location: { ownerTenantPartnerId: null, disableOCPI: false },
        },
        Evse: { evseTypeId: 1, ocpiStatus, Connectors: [{ id: 11 }] },
      },
    });

    it.each(['REMOVED', 'PLANNED'])(
      'skips both tariff broadcasts on an EVSE with ocpiStatus %s',
      async (ocpiStatus) => {
        request.mockResolvedValueOnce(row(ocpiStatus));

        await mod.handleConnectorTariffChange(tariffEvent());

        expect(
          broadcaster.broadcastPatchConnectorTariffs,
        ).not.toHaveBeenCalled();
        expect(
          broadcaster.broadcastPatchConnectorTariffsGireve,
        ).not.toHaveBeenCalled();
      },
    );

    it('broadcasts when the EVSE has no ocpiStatus', async () => {
      request
        .mockResolvedValueOnce(row(null))
        .mockResolvedValueOnce({ ChargingStations: [station(null)] });

      await mod.handleConnectorTariffChange(tariffEvent());

      expect(broadcaster.broadcastPatchConnectorTariffs).toHaveBeenCalledTimes(
        1,
      );
      expect(
        broadcaster.broadcastPatchConnectorTariffsGireve,
      ).toHaveBeenCalledTimes(1);
      // the status computed like the status push (connector 11 Charging)
      expect(request).toHaveBeenLastCalledWith(
        'GET_CHARGING_STATION_BY_ID_QUERY',
        { id: 'ST1' },
      );
      expect(
        broadcaster.broadcastPatchConnectorTariffsGireve.mock.calls[0][8],
      ).toBe('CHARGING');
    });

    it('sends Gireve the BLOCKED status of a car still plugged in after its charge', async () => {
      const plugged = {
        ...station(null),
        connectors: [{ id: 11, evseId: 5, status: 'Occupied' }],
      };
      request
        .mockResolvedValueOnce(row(null))
        .mockResolvedValueOnce({ ChargingStations: [plugged] });
      (
        mod.evseActivityService.findBlockedConnectorIds as jest.Mock
      ).mockResolvedValueOnce(new Set([11]));

      await mod.handleConnectorTariffChange(tariffEvent());

      expect(
        broadcaster.broadcastPatchConnectorTariffsGireve.mock.calls[0][8],
      ).toBe('BLOCKED');
    });

    it('skips only the Gireve PATCH when the EVSE status cannot be computed', async () => {
      request
        .mockResolvedValueOnce(row(null))
        .mockResolvedValueOnce({ ChargingStations: [] });

      await mod.handleConnectorTariffChange(tariffEvent());

      expect(broadcaster.broadcastPatchConnectorTariffs).toHaveBeenCalledTimes(
        1,
      );
      expect(
        broadcaster.broadcastPatchConnectorTariffsGireve,
      ).not.toHaveBeenCalled();
    });
  });

  // OCPP 2.0.1: the station reports Occupied (not Charging) and sends it
  // 0.4-0.5 s before TransactionEvent Started; the end of a transaction
  // changes no connector status
  describe('EVSE status follows transactions (OCPP 2.0.1)', () => {
    // DB state read by the handlers: connector 11 of EVSE 5, its transaction
    let connectorStatus: string;
    let activeTransactions: Array<{
      id: number;
      evseId: number;
      connectorId: number | null;
    }>;
    let location: object;
    let evse5OcpiStatus: string | null;
    let transactionRow: object | null;

    const startTransaction = () => {
      // connectorId stays null when TransactionEvent.evse has no connectorId
      activeTransactions = [{ id: 900, evseId: 5, connectorId: null }];
      transactionRow = { id: 900, stationId: 'ST1', evseId: 5, isActive: true };
    };
    const endTransaction = () => {
      activeTransactions = [];
      transactionRow = {
        id: 900,
        stationId: 'ST1',
        evseId: 5,
        isActive: false,
      };
    };

    const connectorEvent = (isStatusChanged = true) =>
      makeEvent(
        'Connector',
        {
          id: 11,
          stationId: 'ST1',
          evseId: 5,
          status: connectorStatus,
          updatedAt: '2026-12-10T13:43:11Z',
          tenant,
          disableOCPI: false,
        },
        isStatusChanged,
      );
    // TransactionNotify INSERT: the whole row
    const transactionInsert = () =>
      makeEvent('Transaction', {
        id: 900,
        transactionId: 'TX-1',
        tenantId: 1,
        stationId: 'ST1',
        evseId: 5,
        connectorId: null,
        isActive: true,
        updatedAt: '2026-12-10T13:43:11Z',
        tenant,
      });
    // TransactionNotify UPDATE: required fields + changed columns only
    const transactionUpdate = (changed: object) =>
      makeEvent('Transaction', {
        id: 900,
        transactionId: 'TX-1',
        tenantId: 1,
        updatedAt: '2026-12-10T14:01:53Z',
        tenant,
        ...changed,
      });

    const pushed = () =>
      broadcaster.broadcastPatchEvseStatus.mock.calls.map((c) => c[4]);

    beforeEach(() => {
      connectorStatus = 'Available';
      activeTransactions = [];
      location = {
        id: 42,
        ocpiId: 'FR*ZET*P000880',
        ownerTenantPartnerId: null,
        disableOCPI: false,
      };
      evse5OcpiStatus = null;
      transactionRow = null;
      request.mockImplementation(async (query: string) =>
        query === 'GET_TRANSACTION_EVSE_QUERY'
          ? { Transactions_by_pk: transactionRow }
          : {
              ChargingStations: [
                {
                  ...station(evse5OcpiStatus),
                  location,
                  connectors: [
                    { id: 11, evseId: 5, status: connectorStatus },
                    { id: 21, evseId: 6, status: 'Available' },
                  ],
                  activeTransactions,
                },
              ],
            },
      );
    });

    it('Occupied then Started: CHARGING once the transaction starts', async () => {
      connectorStatus = 'Occupied';
      await mod.handleConnectorUpdate(connectorEvent());
      startTransaction();
      await mod.handleTransactionChange(transactionInsert());

      // AVAILABLE was already sent before the plug-in: the broadcaster drops it
      expect(pushed()).toEqual(['AVAILABLE', 'CHARGING']);
      const [t, evse, , locationOcpiId] =
        broadcaster.broadcastPatchEvseStatus.mock.calls[1];
      expect(t).toBe(tenant);
      expect(evse).toMatchObject({ id: 5, stationId: 'ST1', evseTypeId: 1 });
      expect(locationOcpiId).toBe('FR*ZET*P000880');
    });

    it('Started then Occupied: CHARGING once the car is reported', async () => {
      startTransaction();
      await mod.handleTransactionChange(transactionInsert());
      connectorStatus = 'Occupied';
      await mod.handleConnectorUpdate(connectorEvent());

      // the first AVAILABLE is dropped by the broadcaster (same as last sent)
      expect(pushed()).toEqual(['AVAILABLE', 'CHARGING']);
    });

    it('Ended with the cable still plugged: BLOCKED', async () => {
      connectorStatus = 'Occupied';
      endTransaction();
      (
        mod.evseActivityService.findBlockedConnectorIds as jest.Mock
      ).mockResolvedValueOnce(new Set([11]));

      await mod.handleTransactionChange(transactionUpdate({ isActive: false }));

      expect(request).toHaveBeenCalledWith('GET_TRANSACTION_EVSE_QUERY', {
        id: 900,
      });
      // asked about this EVSE only, with its connectors
      const [stations] = (
        mod.evseActivityService.findBlockedConnectorIds as jest.Mock
      ).mock.calls[0];
      expect(stations).toHaveLength(1);
      expect(stations[0].evses).toEqual([
        expect.objectContaining({
          id: 5,
          evseTypeId: 1,
          connectors: [{ id: 11, evseId: 5, status: 'Occupied' }],
        }),
      ]);
      expect(pushed()).toEqual(['BLOCKED']);
    });

    it('a transaction the station never closed does not make an idle EVSE CHARGING', async () => {
      connectorStatus = 'Available';
      startTransaction();

      await mod.handleConnectorUpdate(connectorEvent(false));

      expect(pushed()).toEqual(['AVAILABLE']);
    });

    it('unplugged after the end: AVAILABLE', async () => {
      connectorStatus = 'Available';

      await mod.handleConnectorUpdate(connectorEvent());

      expect(pushed()).toEqual(['AVAILABLE']);
    });

    it('recomputes on a connector update without a status change (15 min TriggerMessage)', async () => {
      connectorStatus = 'Occupied';
      startTransaction();

      await mod.handleConnectorUpdate(connectorEvent(false));

      expect(pushed()).toEqual(['CHARGING']);
    });

    it('recomputes when a later TransactionEvent sets the EVSE', async () => {
      connectorStatus = 'Occupied';
      startTransaction();

      await mod.handleTransactionChange(transactionUpdate({ evseId: 5 }));

      expect(pushed()).toEqual(['CHARGING']);
    });

    it('ignores transaction updates that neither start, end nor move it', async () => {
      await mod.handleTransactionChange(
        transactionUpdate({ totalKwh: 3.2, chargingState: 'Charging' }),
      );

      expect(request).not.toHaveBeenCalled();
      expect(pushed()).toEqual([]);
    });

    it('does not PATCH for a transaction without an EVSE', async () => {
      transactionRow = {
        id: 900,
        stationId: 'ST1',
        evseId: null,
        isActive: true,
      };

      await mod.handleTransactionChange(transactionInsert());

      expect(pushed()).toEqual([]);
    });

    it.each([
      ['partner-owned', { ownerTenantPartnerId: 7, disableOCPI: false }],
      ['OCPI-disabled', { ownerTenantPartnerId: null, disableOCPI: true }],
    ])('does not PATCH on a %s location', async (_label, flags) => {
      location = { id: 42, ocpiId: 'FR*ZET*P000880', ...flags };
      startTransaction();

      await mod.handleTransactionChange(transactionInsert());

      expect(pushed()).toEqual([]);
    });

    it.each(['REMOVED', 'PLANNED'])(
      'does not PATCH a transaction status over an EVSE with ocpiStatus %s',
      async (ocpiStatus) => {
        evse5OcpiStatus = ocpiStatus;
        startTransaction();

        await mod.handleTransactionChange(transactionInsert());

        expect(pushed()).toEqual([]);
      },
    );
  });
});
