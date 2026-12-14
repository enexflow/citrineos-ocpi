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

// @zetra/citrineos-base is ESM-only and Jest's CJS runtime cannot parse it:
// stub the enum the real status mapping reads (as EvseMapper.status.test.ts)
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

jest.mock('@citrineos/ocpi-base', () => {
  const { Token: TypediToken } = require('typedi');
  const path = require('path');

  // 00_Base may resolve @zetra/citrineos-base to another copy (a local
  // citrineos-core link): give it the same stub before loading the mapper.
  // Only then: on the same copy (CI) this would make the stub load itself.
  const coreBaseFrom00Base = require.resolve('@zetra/citrineos-base', {
    paths: [path.join(__dirname, '../../../../00_Base')],
  });
  if (coreBaseFrom00Base !== require.resolve('@zetra/citrineos-base')) {
    jest.doMock(coreBaseFrom00Base, () =>
      jest.requireMock('@zetra/citrineos-base'),
    );
  }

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
    // subscribe / unsubscribe the receiver: nothing to do here
    async initHandlers(): Promise<void> {}
    async stopHandlers(): Promise<void> {}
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
    // the real status rules and push queue: the module's behaviour depends on
    // them (EvseMapper.status.test.ts and EvseStatusPushState.test.ts cover
    // them on their own)
    EvseMapper: jest.requireActual(
      '../../../../00_Base/src/mapper/LocationMapper',
    ).EvseMapper,
    ConnectorMapper: jest.requireActual(
      '../../../../00_Base/src/mapper/LocationMapper',
    ).ConnectorMapper,
    EvseStatusPushState: jest.requireActual(
      '../../../../00_Base/src/services/EvseStatusPushState',
    ).EvseStatusPushState,
    // nothing blocked unless a test says so (its queries:
    // EvseActivityService.test.ts)
    EvseActivityService: class {
      findBlockedConnectors = jest.fn(async () => ({ ids: new Set<number>() }));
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
    // the real rules, watched to see which connectors they are given
    jest.spyOn(EvseMapper, 'mapEvseStatusFromConnectors');
    request = jest.fn();
    broadcaster = {
      // true: every partner acknowledged (or already had it)
      broadcastPatchEvseStatus: jest.fn().mockResolvedValue(true),
      broadcastPatchConnectorTariffs: jest.fn().mockResolvedValue(undefined),
      broadcastPatchConnectorTariffsGireve: jest.fn().mockResolvedValue(true),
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

  afterEach(() => {
    mod.evseStatusPushState.cancelAll();
    jest.useRealTimers();
  });

  /** what the station history says: connector 11 BLOCKED, or due at a time */
  const blocked = (result: { ids: number[]; recheckAt?: Date }) =>
    (
      mod.evseActivityService.findBlockedConnectors as jest.Mock
    ).mockResolvedValueOnce({ ...result, ids: new Set(result.ids) });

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
    const tariffEvent = (connectorId = 11): IDtoEvent<any> => ({
      _eventId: 'e2',
      _context: { eventType: 'UPDATE', objectType: 'ConnectorTariff' } as any,
      _payload: {
        connectorId,
        tenantId: 1,
        tenantPartnerId: null,
        updatedAt: '2026-11-18T10:00:00Z',
        tenant,
      },
    });

    // DB state: EVSE 5 has connectors 11 and 12, EVSE 6 has connector 21
    let evse5OcpiStatus: string | null;
    let tariffOf: Record<number, string>;
    let stations: object[];
    const evseOf = (connectorId: number) => (connectorId === 21 ? 6 : 5);
    const connectorsOf = (evseId: number) =>
      (evseId === 5 ? [11, 12] : [21]).map((id) => ({
        id,
        tariffs: [{ Tariff: { ocpiTariffId: tariffOf[id] } }],
      }));
    const row = (connectorId: number) => ({
      Connectors_by_pk: {
        id: connectorId,
        evseId: evseOf(connectorId),
        stationId: 'ST1',
        updatedAt: '2026-11-18T10:00:00Z',
        tariffs: [{ Tariff: { ocpiTariffId: tariffOf[connectorId] } }],
        ChargingStation: {
          locationId: 42,
          Location: { id: 42, ownerTenantPartnerId: null, disableOCPI: false },
        },
        Evse: {
          evseTypeId: evseOf(connectorId) === 5 ? 1 : 2,
          ocpiStatus: evseOf(connectorId) === 5 ? evse5OcpiStatus : null,
          Connectors: connectorsOf(evseOf(connectorId)),
        },
      },
    });
    const gireveCalls = () =>
      broadcaster.broadcastPatchConnectorTariffsGireve.mock.calls;
    // the Gireve PATCH of an EVSE leaves after this delay
    const afterBatchDelay = () => jest.advanceTimersByTimeAsync(5_000);

    beforeEach(() => {
      jest.useFakeTimers();
      evse5OcpiStatus = null;
      tariffOf = { 11: 'T1', 12: 'T1', 21: 'T1' };
      stations = [station(null)];
      request.mockImplementation(
        async (query: string, vars: { connectorId?: number }) =>
          query === 'GET_OWN_CONNECTOR_FOR_TARIFF_BROADCAST_QUERY'
            ? row(vars.connectorId!)
            : { ChargingStations: stations },
      );
    });

    it.each(['REMOVED', 'PLANNED'])(
      'skips both tariff broadcasts on an EVSE with ocpiStatus %s',
      async (ocpiStatus) => {
        evse5OcpiStatus = ocpiStatus;

        await mod.handleConnectorTariffChange(tariffEvent());
        await afterBatchDelay();

        expect(
          broadcaster.broadcastPatchConnectorTariffs,
        ).not.toHaveBeenCalled();
        expect(
          broadcaster.broadcastPatchConnectorTariffsGireve,
        ).not.toHaveBeenCalled();
      },
    );

    it('PATCHes the connector at once, and Gireve the EVSE after the delay', async () => {
      await mod.handleConnectorTariffChange(tariffEvent());

      expect(broadcaster.broadcastPatchConnectorTariffs).toHaveBeenCalledTimes(
        1,
      );
      expect(gireveCalls()).toHaveLength(0);

      const before = Date.now();
      await afterBatchDelay();

      expect(gireveCalls()).toHaveLength(1);
      const [, locationId, stationId, evseTypeId, connectors, , tariffIds] =
        gireveCalls()[0];
      expect([locationId, stationId, evseTypeId]).toEqual(['42', 'ST1', 1]);
      expect(connectors.map((c: { id: number }) => c.id)).toEqual([11, 12]);
      expect(tariffIds).toEqual(['T1']);
      // the status computed like the status push (connector 11 Charging)
      expect(gireveCalls()[0][8]).toBe('CHARGING');
      // fresh: it carries the status, which must not look older
      expect(gireveCalls()[0][7].getTime()).toBeGreaterThanOrEqual(before);
    });

    it('a bulk change on the connectors of an EVSE gives one Gireve PATCH, read when it leaves', async () => {
      // events of a bulk change, a second apart
      await mod.handleConnectorTariffChange(tariffEvent(11));
      await jest.advanceTimersByTimeAsync(1_000);
      tariffOf[11] = 'T2';
      await mod.handleConnectorTariffChange(tariffEvent(11));
      await jest.advanceTimersByTimeAsync(1_000);
      tariffOf[12] = 'T2';
      await mod.handleConnectorTariffChange(tariffEvent(12));
      await afterBatchDelay();

      expect(broadcaster.broadcastPatchConnectorTariffs).toHaveBeenCalledTimes(
        3,
      );
      expect(gireveCalls()).toHaveLength(1);
      // every connector with its tariffs as they are now
      expect(gireveCalls()[0][4]).toEqual([
        expect.objectContaining({
          id: 11,
          tariffs: [{ Tariff: { ocpiTariffId: 'T2' } }],
        }),
        expect.objectContaining({
          id: 12,
          tariffs: [{ Tariff: { ocpiTariffId: 'T2' } }],
        }),
      ]);
    });

    it('one Gireve PATCH per EVSE', async () => {
      await mod.handleConnectorTariffChange(tariffEvent(11));
      await mod.handleConnectorTariffChange(tariffEvent(21));
      await afterBatchDelay();

      expect(gireveCalls().map((c) => c[3])).toEqual([1, 2]);
    });

    it('a change after the PATCH left gives another one', async () => {
      await mod.handleConnectorTariffChange(tariffEvent());
      await afterBatchDelay();
      await mod.handleConnectorTariffChange(tariffEvent());
      await afterBatchDelay();

      expect(gireveCalls()).toHaveLength(2);
    });

    it('sends Gireve the BLOCKED status of a car still plugged in after its charge', async () => {
      stations = [
        {
          ...station(null),
          connectors: [{ id: 11, evseId: 5, status: 'Occupied' }],
        },
      ];
      blocked({ ids: [11] });

      await mod.handleConnectorTariffChange(tariffEvent());
      await afterBatchDelay();

      expect(gireveCalls()[0][8]).toBe('BLOCKED');
    });

    it('skips the Gireve PATCH if the EVSE was hidden (REMOVED) in the meantime', async () => {
      await mod.handleConnectorTariffChange(tariffEvent());
      evse5OcpiStatus = 'REMOVED';
      await afterBatchDelay();

      expect(broadcaster.broadcastPatchConnectorTariffs).toHaveBeenCalledTimes(
        1,
      );
      expect(gireveCalls()).toHaveLength(0);
    });

    it('skips only the Gireve PATCH when the EVSE status cannot be computed', async () => {
      stations = [];

      await mod.handleConnectorTariffChange(tariffEvent());
      await afterBatchDelay();

      expect(broadcaster.broadcastPatchConnectorTariffs).toHaveBeenCalledTimes(
        1,
      );
      expect(gireveCalls()).toHaveLength(0);
    });

    it('waits for a status push of the station in progress', async () => {
      // only the status push's station read is slow
      let releaseRead!: () => void;
      const held = new Promise<void>((r) => (releaseRead = r));
      let stationReads = 0;
      request.mockImplementation(
        async (query: string, vars: { connectorId?: number }) => {
          if (query === 'GET_OWN_CONNECTOR_FOR_TARIFF_BROADCAST_QUERY')
            return row(vars.connectorId!);
          if (++stationReads === 1) await held;
          return { ChargingStations: stations };
        },
      );
      const statusPush = mod.handleConnectorUpdate(
        makeEvent(
          'Connector',
          {
            id: 11,
            stationId: 'ST1',
            evseId: 5,
            status: 'Charging',
            tenant,
            disableOCPI: false,
          },
          true,
        ),
      );
      await mod.handleConnectorTariffChange(tariffEvent());
      await afterBatchDelay();

      expect(gireveCalls()).toHaveLength(0);

      releaseRead();
      await statusPush;
      await jest.advanceTimersByTimeAsync(0);

      expect(broadcaster.broadcastPatchEvseStatus).toHaveBeenCalledTimes(1);
      expect(gireveCalls()).toHaveLength(1);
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

      // the module recomputes on each event; the broadcaster (mocked here)
      // skips AVAILABLE when it is the last status sent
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

      // no car reported yet when the transaction starts: AVAILABLE, which the
      // broadcaster (mocked here) skips when it is the last status sent
      expect(pushed()).toEqual(['AVAILABLE', 'CHARGING']);
    });

    // connector status and TransactionEvent arrive 0.4 s apart on separate
    // queues: the second read must wait for the first push, or a slow
    // AVAILABLE could be sent after CHARGING and stay there
    it('Occupied and Started at once: reads and pushes one after the other', async () => {
      const flush = () => new Promise((r) => setImmediate(r));
      const events: string[] = [];
      const readDb = request.getMockImplementation()!;
      let releaseFirstRead!: () => void;
      const firstReadHeld = new Promise<void>((r) => (releaseFirstRead = r));
      let stationReads = 0;
      request.mockImplementation(async (query: string, vars: object) => {
        if (query !== 'GET_CHARGING_STATION_BY_ID_QUERY')
          return readDb(query, vars);
        const n = ++stationReads;
        const snapshot = await readDb(query, vars);
        events.push(`read ${n}`);
        if (n === 1) await firstReadHeld;
        return snapshot;
      });
      broadcaster.broadcastPatchEvseStatus.mockImplementation(
        async (...args: unknown[]) => {
          events.push(`push ${args[4]}`);
        },
      );

      connectorStatus = 'Occupied';
      const occupied = mod.handleConnectorUpdate(connectorEvent());
      await flush();
      startTransaction();
      const started = mod.handleTransactionChange(transactionInsert());
      await flush();

      // the transaction event waits behind the slow connector event
      expect(events).toEqual(['read 1']);

      releaseFirstRead();
      await Promise.all([occupied, started]);

      expect(events).toEqual([
        'read 1',
        'push AVAILABLE',
        'read 2',
        'push CHARGING',
      ]);
    });

    it('Ended with the cable still plugged: BLOCKED', async () => {
      connectorStatus = 'Occupied';
      endTransaction();
      blocked({ ids: [11] });

      await mod.handleTransactionChange(transactionUpdate({ isActive: false }));

      expect(request).toHaveBeenCalledWith('GET_TRANSACTION_EVSE_QUERY', {
        id: 900,
      });
      // asked about this EVSE only, with its connectors
      const [stations] = (
        mod.evseActivityService.findBlockedConnectors as jest.Mock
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

    describe('plugged in without a transaction (BLOCKED after 2 minutes)', () => {
      const PLUGGED_IN_MS = 120_000;
      let pluggedInAt: number;

      beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2026-12-10T13:43:11Z') });
        pluggedInAt = Date.now();
        // what the station history says, at the time of each recompute
        (
          mod.evseActivityService.findBlockedConnectors as jest.Mock
        ).mockImplementation(async () => {
          if (activeTransactions.length > 0 || connectorStatus !== 'Occupied')
            return { ids: new Set() };
          const due = pluggedInAt + PLUGGED_IN_MS;
          return Date.now() >= due
            ? { ids: new Set([11]) }
            : { ids: new Set(), recheckAt: new Date(due) };
        });
      });

      it('AVAILABLE at the plug-in, BLOCKED when the 2 minutes are up, with no event', async () => {
        connectorStatus = 'Occupied';
        await mod.handleConnectorUpdate(connectorEvent());
        expect(pushed()).toEqual(['AVAILABLE']);

        await jest.advanceTimersByTimeAsync(PLUGGED_IN_MS);
        expect(pushed()).toEqual(['AVAILABLE']);
        await jest.advanceTimersByTimeAsync(1_000);

        expect(pushed()).toEqual(['AVAILABLE', 'BLOCKED']);
      });

      it('transaction started within the 2 minutes: CHARGING, never BLOCKED', async () => {
        connectorStatus = 'Occupied';
        await mod.handleConnectorUpdate(connectorEvent());
        await jest.advanceTimersByTimeAsync(10_000);
        startTransaction();
        await mod.handleTransactionChange(transactionInsert());
        await jest.advanceTimersByTimeAsync(10 * 60_000);

        expect(pushed()).toEqual(['AVAILABLE', 'CHARGING']);
      });

      it('unplugged within the 2 minutes: no BLOCKED', async () => {
        connectorStatus = 'Occupied';
        await mod.handleConnectorUpdate(connectorEvent());
        await jest.advanceTimersByTimeAsync(30_000);
        connectorStatus = 'Available';
        await mod.handleConnectorUpdate(connectorEvent());
        await jest.advanceTimersByTimeAsync(10 * 60_000);

        expect(pushed()).toEqual(['AVAILABLE', 'AVAILABLE']);
      });

      it('no recheck once the EVSE is hidden (REMOVED)', async () => {
        connectorStatus = 'Occupied';
        await mod.handleConnectorUpdate(connectorEvent());
        evse5OcpiStatus = 'REMOVED';
        await mod.handleConnectorUpdate(connectorEvent(false));
        await jest.advanceTimersByTimeAsync(10 * 60_000);

        expect(pushed()).toEqual(['AVAILABLE']);
      });
    });

    // the Server calls stopHandlers when this pod stops being the leader, and
    // initHandlers when it leads again
    describe('losing the leadership', () => {
      beforeEach(() => {
        jest.useFakeTimers();
        connectorStatus = 'Occupied';
      });

      it('drops the pending BLOCKED recheck and retry', async () => {
        (
          mod.evseActivityService.findBlockedConnectors as jest.Mock
        ).mockResolvedValue({
          ids: new Set(),
          recheckAt: new Date(Date.now() + 120_000),
        });
        broadcaster.broadcastPatchEvseStatus.mockResolvedValueOnce(false);
        await mod.handleConnectorUpdate(connectorEvent());

        await mod.stopHandlers();
        await jest.advanceTimersByTimeAsync(60 * 60_000);

        expect(pushed()).toEqual(['AVAILABLE']);
      });

      it('forgets what it sent, so it sends again once it leads again', async () => {
        mod.evseStatusPushState.recordSent(
          17,
          '/FR/ZET/42/ST1::1',
          'CHARGING' as any,
        );

        await mod.stopHandlers();

        expect(
          mod.evseStatusPushState.isAlreadySent(
            17,
            '/FR/ZET/42/ST1::1',
            'CHARGING' as any,
          ),
        ).toBe(false);
      });

      it('an event still in flight sends nothing, until it leads again', async () => {
        await mod.stopHandlers();
        await mod.handleConnectorUpdate(connectorEvent());
        expect(pushed()).toEqual([]);

        await mod.initHandlers();
        await mod.handleConnectorUpdate(connectorEvent());
        expect(pushed()).toEqual(['AVAILABLE']);
      });

      it('a push running when it is demoted schedules nothing', async () => {
        (
          mod.evseActivityService.findBlockedConnectors as jest.Mock
        ).mockResolvedValue({
          ids: new Set(),
          recheckAt: new Date(Date.now() + 120_000),
        });
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        broadcaster.broadcastPatchEvseStatus.mockImplementationOnce(
          async () => {
            await held;
            return false;
          },
        );
        const running = mod.handleConnectorUpdate(connectorEvent());
        await jest.advanceTimersByTimeAsync(0);

        await mod.stopHandlers();
        const schedule = jest.spyOn(mod.evseStatusPushState, 'schedule');
        release();
        await running;
        await jest.advanceTimersByTimeAsync(60 * 60_000);

        // no timer left behind for the retry or the recheck
        expect(schedule).not.toHaveBeenCalled();
        expect(pushed()).toEqual(['AVAILABLE']);
      });
    });

    describe('a PATCH a partner refused or failed', () => {
      beforeEach(() => {
        jest.useFakeTimers();
        connectorStatus = 'Occupied';
        startTransaction();
      });

      it("is sent again after Gireve's minute", async () => {
        broadcaster.broadcastPatchEvseStatus.mockResolvedValueOnce(false);

        await mod.handleTransactionChange(transactionInsert());
        await jest.advanceTimersByTimeAsync(64_000);
        expect(pushed()).toEqual(['CHARGING']);
        await jest.advanceTimersByTimeAsync(1_000);

        expect(pushed()).toEqual(['CHARGING', 'CHARGING']);
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        expect(pushed()).toEqual(['CHARGING', 'CHARGING']);
      });

      it('at most 3 times, then the next connector update takes over', async () => {
        broadcaster.broadcastPatchEvseStatus.mockResolvedValue(false);

        await mod.handleTransactionChange(transactionInsert());
        await jest.advanceTimersByTimeAsync(60 * 60_000);

        expect(pushed()).toHaveLength(4);
      });

      it('the retry sends the status computed then, not the refused one', async () => {
        broadcaster.broadcastPatchEvseStatus.mockResolvedValueOnce(false);

        await mod.handleTransactionChange(transactionInsert());
        endTransaction();
        connectorStatus = 'Available';
        await jest.advanceTimersByTimeAsync(65_000);

        expect(pushed()).toEqual(['CHARGING', 'AVAILABLE']);
      });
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
