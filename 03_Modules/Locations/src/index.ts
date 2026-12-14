// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import type {
  GetChargingStationByIdQueryResult,
  GetChargingStationByIdQueryVariables,
  GetOwnConnectorForTariffBroadcastQueryVariables,
  GetOwnConnectorForTariffBroadcastQueryResult,
  GetTransactionEvseQueryResult,
  GetTransactionEvseQueryVariables,
  IDtoEvent,
  OcpiConfig,
} from '@citrineos/ocpi-base';
import {
  AbstractDtoModule,
  AsDtoEventHandler,
  ConnectorMapper,
  DtoEventObjectType,
  DtoEventType,
  EvseActivityService,
  EvseMapper,
  EvseStatusPushState,
  GET_CHARGING_STATION_BY_ID_QUERY,
  GET_OWN_CONNECTOR_FOR_TARIFF_BROADCAST_QUERY,
  GET_TRANSACTION_EVSE_QUERY,
  LocationsBroadcaster,
  OcpiConfigToken,
  OcpiGraphqlClient,
  OcpiModule,
  OWN_LOCATION_OCPI_ID,
  RabbitMqDtoReceiver,
} from '@citrineos/ocpi-base';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { LocationsModuleApi } from './module/LocationsModuleApi.js';
import type {
  ChargingStationDto,
  ConnectorDto,
  EvseDto,
  LocationDto,
  TenantDto,
} from '@zetra/citrineos-base';
import { Inject, Service } from 'typedi';
import { logDbBroadcast } from '@citrineos/ocpi-base';
import type { EvseStatus } from '@citrineos/ocpi-base/src/model/EvseStatus.js';

export { LocationsModuleApi } from './module/LocationsModuleApi.js';
export type { ILocationsModuleApi } from './module/ILocationsModuleApi.js';

/**
 * Evses.ocpiStatus values that override the status computed from the
 * connectors (see EvseMapper.resolveOurEvseStatus). REMOVED hides an EVSE from
 * OCPI; PLANNED announces one that is not live yet. While one is set, connector
 * events must not push a computed status that would contradict it.
 */
const OCPI_STATUS_OVERRIDES: ReadonlySet<string> = new Set([
  'REMOVED',
  'PLANNED',
]);

const ocpiStatusOverride = (
  ocpiStatus: string | null | undefined,
): EvseStatus | undefined =>
  ocpiStatus != null && OCPI_STATUS_OVERRIDES.has(ocpiStatus)
    ? (ocpiStatus as EvseStatus)
    : undefined;

/** recheck a little after a car turns BLOCKED, so the history shows it */
const RECHECK_MARGIN_MS = 1_000;
/** a rejected or failed status PATCH is sent again after Gireve's 1 min */
const STATUS_RETRY_DELAY_MS = 65_000;
/** then the next connector update (15 min TriggerMessage) takes over */
const MAX_STATUS_RETRIES = 3;
/**
 * Tariff changes of one EVSE within this delay give a single Gireve PATCH
 * (EVSE with all its connectors): a bulk change on N connectors would
 * otherwise send N PATCHes, all but the first refused (2914).
 */
const GIREVE_TARIFF_PATCH_DELAY_MS = 5_000;

const statusTimerKey = (stationId: string, evseDbId: number) =>
  `status ${stationId} ${evseDbId}`;
const gireveTariffTimerKey = (stationId: string, evseDbId: number) =>
  `gireve-tariff ${stationId} ${evseDbId}`;

type EvseNotifyPayload = Partial<EvseDto> & {
  tenant?: TenantDto;
  ownerTenantPartner?: {
    id: number;
    partyId?: string;
    countryCode?: string;
  };
  ocpiUid?: string | null;
  // only present when it changed: EvseNotify carries changed columns only
  ocpiStatus?: string | null;
  // parent location's flag, carried by EvseNotify
  disableOCPI?: boolean | null;
};
type ConnectorNotifyPayload = Partial<ConnectorDto> & {
  tenant?: TenantDto;
  ownerTenantPartner?: {
    id: number;
    partyId?: string;
    countryCode?: string;
  };
  ocpiId?: string | null;
  // parent location's flag, carried by ConnectorNotify
  disableOCPI?: boolean | null;
};
type ConnectorTariffNotifyPayload = {
  connectorId: number;
  tenantId: number;
  tenantPartnerId?: number | null;
  tariff_ids?: string[];
  updatedAt: string;
  tenant?: TenantDto;
};
// INSERT: the whole row; UPDATE: id, transactionId, tenantId, updatedAt and the
// changed columns only
type TransactionNotifyPayload = {
  id: number;
  transactionId?: string;
  isActive?: boolean;
  evseId?: number | null;
  tenant?: TenantDto;
};
@Service()
export class LocationsModule extends AbstractDtoModule implements OcpiModule {
  constructor(
    @Inject(OcpiConfigToken) config: OcpiConfig,
    readonly logger: Logger<ILogObj>,
    readonly locationsBroadcaster: LocationsBroadcaster,
    readonly ocpiGraphqlClient: OcpiGraphqlClient,
    readonly evseStatusPushState: EvseStatusPushState,
    readonly evseActivityService: EvseActivityService,
  ) {
    super(config, new RabbitMqDtoReceiver(config, logger), logger);
  }

  /** set by stopHandlers / shutdown: this pod no longer pushes EVSE status */
  private stopped = false;

  getController(): any {
    return LocationsModuleApi;
  }

  async init(): Promise<void> {
    this._logger.info('Initializing Locations Module...');
    await this._receiver.init();
    this._logger.info('Locations Module initialized successfully.');
  }

  async shutdown(): Promise<void> {
    this._logger.info('Shutting down Locations Module...');
    this.stopped = true;
    this.evseStatusPushState.reset();
    await super.shutdown();
  }

  /**
   * Event handlers and the EVSE status timers run together: only on the
   * leader.
   */
  async initHandlers(): Promise<void> {
    this.stopped = false;
    await super.initHandlers();
  }

  /**
   * No longer the leader: drop the timers (BLOCKED recheck, retry, Gireve
   * tariff batch) and the record of what was sent, and let a push already
   * queued or an event already in flight send nothing more.
   */
  async stopHandlers(): Promise<void> {
    this.stopped = true;
    this.evseStatusPushState.reset();
    await super.stopHandlers();
  }

  @AsDtoEventHandler(
    DtoEventType.INSERT,
    DtoEventObjectType.Location,
    'LocationNotification',
  )
  async handleLocationInsert(event: IDtoEvent<LocationDto>): Promise<void> {
    logDbBroadcast(this._logger, 'debug', 'Handling Location Insert:', event);
    const locationDto = event._payload;

    const tenant = locationDto.tenant;
    // if the location is owned by a tenant partner, don't broadcast
    if ((locationDto as any).ownerTenantPartnerId != null) {
      logDbBroadcast(
        this._logger,
        'debug',
        'Location Insert for tenant partner, skipping broadcast.',
        event,
      );
      return;
    }

    // await this.locationsBroadcaster.broadcastPutLocation(tenant!, locationDto);
  }

  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.Location,
    'LocationNotification',
  )
  async handleLocationUpdate(
    event: IDtoEvent<
      Partial<LocationDto> & {
        tenant?: TenantDto;
        ownerTenantPartnerId?: number;
      }
    >,
  ): Promise<void> {
    logDbBroadcast(this._logger, 'debug', 'Handling Location Update:', event);
    const locationDto = event._payload;
    const tenant = locationDto.tenant;

    // if the location is owned by a tenant partner, don't broadcast
    if (
      locationDto.ownerTenantPartnerId != null ||
      event._payload?.ownerTenantPartnerId != null
    ) {
      logDbBroadcast(
        this._logger,
        'debug',
        'Location Update for tenant partner, skipping broadcast.',
        event,
      );
      return;
    }

    // if the location is not owned by a tenant partner, we can broadcast the update
    // await this.locationsBroadcaster.broadcastPatchLocation(
    //   tenant!,
    //   locationDto,
    // );
  }

  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.ChargingStation,
    'ChargingStationNotification',
  )
  async handleChargingStationUpdate(
    event: IDtoEvent<Partial<ChargingStationDto>>,
  ): Promise<void> {
    // logDbBroadcast(
    //   this._logger,
    //   'debug',
    //   'Handling Charging Station Update:',
    //   event,
    // );
    // Updates are Location/Evse PATCH requests
    // await this.locationsBroadcaster.broadcastPatchEvse(event._payload); // todo
  }

  @AsDtoEventHandler(
    DtoEventType.INSERT,
    DtoEventObjectType.Evse,
    'EvseNotification',
  )
  async handleEvseInsert(event: IDtoEvent<EvseDto>): Promise<void> {
    logDbBroadcast(this._logger, 'debug', 'Handling EVSE Insert:', event);
    const evseDto = event._payload;
    if ((evseDto as any).ocpiUid != null) return;
    const tenant = evseDto.tenant;
    const chargingStationResponse = await this.ocpiGraphqlClient.request<
      GetChargingStationByIdQueryResult,
      GetChargingStationByIdQueryVariables
    >(GET_CHARGING_STATION_BY_ID_QUERY, { id: evseDto.stationId });
    if (!chargingStationResponse.ChargingStations[0]) {
      this._logger.error(
        `Charging Station not found for ID ${evseDto.stationId}, cannot broadcast.`,
      );
      return;
    }
    const chargingStationDto = chargingStationResponse
      .ChargingStations[0] as unknown as ChargingStationDto;

    // await this.locationsBroadcaster.broadcastPutEvse(
    //   tenant!,
    //   evseDto,
    //   chargingStationDto,
    // );
  }

  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.Evse,
    'EvseNotification',
  )
  async handleEvseUpdate(event: IDtoEvent<EvseNotifyPayload>): Promise<void> {
    logDbBroadcast(this._logger, 'debug', 'Handling EVSE Update:', event);
    const evseDto = event._payload;

    // if the evse is owned by a tenant partner, don't broadcast
    if (
      evseDto.ocpiUid != null ||
      event._payload?.ownerTenantPartner?.id != null
    ) {
      this._logger.debug('Evse Update for tenant partner, skipping broadcast.');
      return;
    }

    // only Evses.ocpiStatus changes are pushed (e.g. an EVSE hidden from OCPI
    // with REMOVED, or brought back with null); EvseNotify carries changed
    // columns only, so the key is absent when ocpiStatus did not change
    if (!('ocpiStatus' in evseDto)) return;

    // whole location disabled: disable-location-ocpi PATCHes its EVSEs itself
    if (evseDto.disableOCPI === true) {
      logDbBroadcast(
        this._logger,
        'debug',
        'EVSE ocpiStatus change with OCPI disabled on location, skipping broadcast.',
        event,
      );
      return;
    }

    const override = ocpiStatusOverride(evseDto.ocpiStatus);
    if (!override) {
      // back to null (or any non-override value): publish the real status
      // again, computed like every other push (transactions, BLOCKED)
      await this.pushEvseStatus(
        evseDto.tenant!,
        evseDto.stationId!,
        evseDto.id!,
        `ocpiStatus ${evseDto.ocpiStatus ?? 'cleared'}`,
      );
      return;
    }

    await this.evseStatusPushState.runExclusive(
      evseDto.stationId!,
      async () => {
        if (this.stopped) return;
        const chargingStationResponse = await this.ocpiGraphqlClient.request<
          GetChargingStationByIdQueryResult,
          GetChargingStationByIdQueryVariables
        >(GET_CHARGING_STATION_BY_ID_QUERY, { id: evseDto.stationId! });
        const station = chargingStationResponse.ChargingStations[0];
        if (!station) {
          this._logger.error(
            `Charging Station not found for ID ${evseDto.stationId}, cannot broadcast.`,
          );
          return;
        }
        const evse = station.evses?.find((e) => e.id === evseDto.id);
        if (!evse) {
          this._logger.error(
            `EVSE ${evseDto.id} not found on station ${evseDto.stationId}`,
          );
          return;
        }
        this._logger.info(
          `EVSE ${station.id}::${evse.evseTypeId} status ${override} (ocpiStatus)`,
        );

        // ocpiStatus is often set without touching updatedAt (Hasura mutation),
        // and partners may drop a PATCH older than what they hold
        await this.locationsBroadcaster.broadcastPatchEvseStatus(
          evseDto.tenant!,
          evse as unknown as EvseDto,
          new Date(),
          OWN_LOCATION_OCPI_ID({
            id: station.locationId,
            ocpiId: station.location?.ocpiId,
          }),
          override,
        );
      },
    );
  }

  @AsDtoEventHandler(
    DtoEventType.INSERT,
    DtoEventObjectType.Connector,
    'ConnectorNotification',
  )
  async handleConnectorInsert(event: IDtoEvent<ConnectorDto>): Promise<void> {
    logDbBroadcast(this._logger, 'debug', 'Handling Connector Insert:', event);
    const connectorDto = event._payload;
    const tenant = connectorDto.tenant;
    if ((connectorDto as any).ocpiId != null) return;
    const chargingStationResponse = await this.ocpiGraphqlClient.request<
      GetChargingStationByIdQueryResult,
      GetChargingStationByIdQueryVariables
    >(GET_CHARGING_STATION_BY_ID_QUERY, { id: connectorDto.stationId });
    if (!chargingStationResponse.ChargingStations[0]) {
      this._logger.error(
        `Charging Station not found for ID ${connectorDto.stationId}, cannot broadcast.`,
      );
      return;
    }
    connectorDto.chargingStation = chargingStationResponse
      .ChargingStations[0] as unknown as ChargingStationDto;

    // await this.locationsBroadcaster.broadcastPutConnector(
    //   tenant!,
    //   connectorDto,
    // );
  }

  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.Connector,
    'ConnectorNotification',
  )
  async handleConnectorUpdate(
    event: IDtoEvent<ConnectorNotifyPayload>,
  ): Promise<void> {
    logDbBroadcast(this._logger, 'debug', 'Handling Connector Update:', event);
    const connectorDto = event._payload;

    // if the connector is owned by a tenant partner, don't broadcast
    if (
      connectorDto.ocpiId != null ||
      event._payload?.ownerTenantPartner?.id != null
    )
      return;

    // if OCPI is disabled for the parent location, don't broadcast
    if (connectorDto.disableOCPI === true) {
      logDbBroadcast(
        this._logger,
        'debug',
        'Connector Update with OCPI disabled, skipping broadcast.',
        event,
      );
      return;
    }
    // every update, not only status changes: the TriggerMessage
    // StatusNotification every 15 min then repairs a missed push (no PATCH
    // when the status is unchanged)
    await this.pushEvseStatus(
      connectorDto.tenant!,
      connectorDto.stationId!,
      connectorDto.evseId!,
      `connector ${connectorDto.id} ${event.isStatusChanged ? `status ${connectorDto.status}` : 'update'}`,
    );
  }

  @AsDtoEventHandler(
    DtoEventType.INSERT,
    DtoEventObjectType.Transaction,
    'TransactionNotification',
  )
  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.Transaction,
    'TransactionNotification',
  )
  async handleTransactionChange(
    event: IDtoEvent<TransactionNotifyPayload>,
  ): Promise<void> {
    const payload = event._payload;
    // a start or an end (isActive), or the EVSE set by a later TransactionEvent
    // (evseId); meter updates leave the EVSE status as it is
    if (!('isActive' in payload) && !('evseId' in payload)) return;
    logDbBroadcast(
      this._logger,
      'debug',
      'Handling Transaction change for EVSE status:',
      event,
    );

    const result = await this.ocpiGraphqlClient.request<
      GetTransactionEvseQueryResult,
      GetTransactionEvseQueryVariables
    >(GET_TRANSACTION_EVSE_QUERY, { id: payload.id });
    const transaction = result.Transactions_by_pk;
    if (!transaction?.stationId || transaction.evseId == null) return;

    await this.pushEvseStatus(
      payload.tenant!,
      transaction.stationId,
      transaction.evseId,
      `transaction ${payload.transactionId ?? payload.id} ${transaction.isActive ? 'active' : 'ended'}`,
    );
  }

  /**
   * Recomputes the OCPI status of one of our EVSEs from the DB and PATCHes it
   * when it differs from the last one sent. Called on connector updates and on
   * transaction start/end: in OCPP 2.0.1 the station sends Occupied before
   * TransactionEvent Started, and the end of a transaction changes no
   * connector status. One station at a time, so the later event reads the DB
   * after the earlier one has pushed.
   *
   * Also schedules the next recompute of the EVSE, when one is due: a car
   * Occupied without a transaction turns BLOCKED after a delay, with no event
   * at that moment; a PATCH a partner refused (2914) or failed is sent again.
   */
  private async pushEvseStatus(
    tenant: TenantDto,
    stationId: string,
    evseDbId: number,
    reason: string,
    retry = 0,
  ): Promise<void> {
    await this.evseStatusPushState.runExclusive(stationId, async () => {
      if (this.stopped) return;
      const timerKey = statusTimerKey(stationId, evseDbId);
      const computed = await this.computeEvseStatus(stationId, evseDbId);
      if (!computed) {
        this.evseStatusPushState.cancel(timerKey);
        return;
      }
      const { status, evse, locationOcpiId, recheckAt } = computed;
      this._logger.info(
        `EVSE ${stationId}::${evse.evseTypeId} status ${status} (${reason})`,
      );

      // now, not the connector's updatedAt: a transaction-driven push must not
      // carry an older last_updated than the previous one
      const acknowledged =
        await this.locationsBroadcaster.broadcastPatchEvseStatus(
          tenant,
          evse as unknown as EvseDto,
          new Date(),
          locationOcpiId,
          status,
        );

      // demoted while this push ran: the new leader takes over
      if (this.stopped) return;
      if (!acknowledged && retry < MAX_STATUS_RETRIES) {
        this.evseStatusPushState.schedule(timerKey, STATUS_RETRY_DELAY_MS, () =>
          this.pushEvseStatus(
            tenant,
            stationId,
            evseDbId,
            `retry ${retry + 1} of a refused PATCH`,
            retry + 1,
          ),
        );
      }
      if (recheckAt) {
        this.evseStatusPushState.schedule(
          timerKey,
          recheckAt.getTime() - Date.now() + RECHECK_MARGIN_MS,
          () =>
            this.pushEvseStatus(
              tenant,
              stationId,
              evseDbId,
              'plugged in without a transaction',
            ),
        );
      } else if (acknowledged) {
        this.evseStatusPushState.cancel(timerKey);
      }
    });
  }

  /**
   * The OCPI status of one of our EVSEs, from its connectors, its transactions
   * and, for a car Occupied without a transaction, the station history (since
   * when it is plugged in).
   * Undefined when the EVSE must not get a computed status: partner-owned or
   * OCPI-disabled location, ocpiStatus REMOVED / PLANNED, or not found.
   */
  private async computeEvseStatus(
    stationId: string,
    evseDbId: number,
  ): Promise<
    | {
        status: EvseStatus;
        evse: {
          id: number;
          stationId?: string | null;
          evseTypeId?: number | null;
        };
        locationOcpiId: string;
        /** when a car Occupied without a transaction turns BLOCKED */
        recheckAt?: Date;
      }
    | undefined
  > {
    const response = await this.ocpiGraphqlClient.request<
      GetChargingStationByIdQueryResult,
      GetChargingStationByIdQueryVariables
    >(GET_CHARGING_STATION_BY_ID_QUERY, { id: stationId });
    const station = response.ChargingStations[0];
    if (!station) {
      this._logger.error(
        `Charging Station not found for ID ${stationId}, cannot broadcast.`,
      );
      return undefined;
    }
    // partner-owned location, or OCPI disabled on it
    if (
      station.location?.ownerTenantPartnerId != null ||
      station.location?.disableOCPI === true
    ) {
      return undefined;
    }
    const evse = station.evses?.find((e) => e.id === evseDbId);
    if (!evse) {
      this._logger.error(`EVSE ${evseDbId} not found on station ${stationId}`);
      return undefined;
    }
    // EVSE hidden from OCPI (REMOVED) or not live yet (PLANNED): a computed
    // status would bring it back at partners
    if (ocpiStatusOverride(evse.ocpiStatus)) {
      this._logger.debug(
        `EVSE ${stationId}::${evse.evseTypeId} has ocpiStatus ${evse.ocpiStatus}, no computed status`,
      );
      return undefined;
    }

    const connectors =
      station.connectors?.filter((c) => c.evseId === evseDbId) ?? [];
    const blocked = await this.evseActivityService.findBlockedConnectors([
      { ...station, evses: [{ ...evse, connectors }] },
    ]);
    const status = EvseMapper.mapEvseStatusFromConnectors(
      connectors as unknown as ConnectorDto[],
      EvseMapper.activeTransactionConnectorIds(station),
      EvseMapper.evseActivity(station, evseDbId, blocked.ids),
    );
    return {
      status,
      evse,
      locationOcpiId: OWN_LOCATION_OCPI_ID({
        id: station.locationId,
        ocpiId: station.location?.ocpiId,
      }),
      recheckAt: blocked.recheckAt,
    };
  }

  @AsDtoEventHandler(
    DtoEventType.INSERT,
    DtoEventObjectType.ConnectorTariff,
    'ConnectorTariffNotification',
  )
  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.ConnectorTariff,
    'ConnectorTariffNotification',
  )
  @AsDtoEventHandler(
    DtoEventType.DELETE,
    DtoEventObjectType.ConnectorTariff,
    'ConnectorTariffNotification',
  )
  async handleConnectorTariffChange(
    event: IDtoEvent<ConnectorTariffNotifyPayload>,
  ): Promise<void> {
    const payload = event._payload;

    if (payload.tenantPartnerId != null) return;

    // according to OCPI we should to set a tariff update the body should be something like this:
    // {
    //   "tariff_ids": ["15"],
    //   "last_updated": "2019-06-24T12:39:09Z"
    // }
    // but as gireve put tariff on EVSE they require
    //"PATCH  ToIOP_receiver_locations-evse" :
    // You have transfer the status (=AVAILABLE) of the evse
    // AND you also transfer the information of the new tariff.ID associated to the connector.
    // so we need to get the evse and the connectors and the tariffs and broadcast the evse status and the connectors with the new tariff
    const target = await this.tariffBroadcastTarget(
      payload.connectorId,
      payload.tariff_ids,
      event,
    );
    if (!target) return;
    const { row, locationId, evseTypeId, tariffIds } = target;
    const tenant = payload.tenant;

    // broadcast the tariff update for non gireve partners in OCPI specs format
    await this.locationsBroadcaster.broadcastPatchConnectorTariffs(
      tenant!,
      locationId,
      row.stationId!,
      evseTypeId,
      row.id,
      tariffIds,
      new Date(payload.updatedAt ?? row.updatedAt),
    );

    // broadcast the tariff update for gireve partners in Gireve specs format:
    // a PATCH of the EVSE with all its connectors, each with its tariffs, read
    // when it is sent. One for all the changes of the EVSE within the delay.
    if (row.evseId == null) {
      this._logger.warn(
        `Connector ${row.id} has no EVSE, skipping the Gireve tariff PATCH.`,
      );
      return;
    }
    if (this.stopped) return;
    this.evseStatusPushState.schedule(
      gireveTariffTimerKey(row.stationId!, row.evseId),
      GIREVE_TARIFF_PATCH_DELAY_MS,
      () => this.pushGireveTariffs(tenant!, row.stationId!, row.id, tariffIds),
    );
  }

  /**
   * The Gireve tariff PATCH of the EVSE of a connector, from the DB as it is
   * now. In the station queue: it carries the EVSE status (Gireve wants it),
   * computed like the status push (CHARGING / BLOCKED from the transactions),
   * and must not overtake a newer status PATCH.
   */
  private async pushGireveTariffs(
    tenant: TenantDto,
    stationId: string,
    connectorId: number,
    fallbackTariffIds: string[],
  ): Promise<void> {
    await this.evseStatusPushState.runExclusive(stationId, async () => {
      if (this.stopped) return;
      const target = await this.tariffBroadcastTarget(
        connectorId,
        fallbackTariffIds,
      );
      if (!target) return;
      const { row, locationId, evseTypeId, tariffIds, evseConnectors } = target;
      const computed =
        row.evseId != null
          ? await this.computeEvseStatus(row.stationId!, row.evseId)
          : undefined;
      if (!computed) {
        this._logger.warn(
          `No EVSE status for connector ${row.id}, skipping the Gireve tariff PATCH.`,
        );
        return;
      }
      await this.locationsBroadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        locationId,
        row.stationId!,
        evseTypeId,
        evseConnectors as unknown as ConnectorDto[],
        row.id,
        tariffIds,
        // now: it carries the status too, which must not look older than the
        // last status PATCH
        new Date(),
        computed.status,
      );
    });
  }

  /**
   * The connector, its EVSE and location, when its tariffs are to be
   * published: our location, OCPI enabled, EVSE not REMOVED / PLANNED.
   */
  private async tariffBroadcastTarget(
    connectorId: number,
    fallbackTariffIds: string[] | undefined,
    event?: IDtoEvent<ConnectorTariffNotifyPayload>,
  ) {
    //query to get the connector and the tariffs and evse with all the connectors (for gireve receiver)
    const connector = await this.ocpiGraphqlClient.request<
      GetOwnConnectorForTariffBroadcastQueryResult,
      GetOwnConnectorForTariffBroadcastQueryVariables
    >(GET_OWN_CONNECTOR_FOR_TARIFF_BROADCAST_QUERY, { connectorId });

    const row = connector.Connectors_by_pk;
    if (!row) return undefined;

    const location = row.ChargingStation?.Location;
    if (!location) {
      this._logger.warn(
        `Connector ${connectorId} has no Location, skipping tariff broadcast.`,
      );
      return undefined;
    }

    // Skip partner-owned locations
    if (location.ownerTenantPartnerId != null) return undefined;

    // if OCPI is disabled for the parent location, don't broadcast
    if (location.disableOCPI === true) {
      logDbBroadcast(
        this._logger,
        'debug',
        'Connector Tariff change with OCPI disabled, skipping broadcast.',
        event ?? { connectorId },
      );
      return undefined;
    }

    // EVSE hidden from OCPI (REMOVED) or not live yet (PLANNED): tariff PATCHes
    // on it are pointless, and the Gireve one carries a computed EVSE status
    // that would bring it back
    if (ocpiStatusOverride(row.Evse?.ocpiStatus)) {
      logDbBroadcast(
        this._logger,
        'debug',
        `Connector Tariff change on EVSE with ocpiStatus ${row.Evse?.ocpiStatus}, skipping broadcast.`,
        event ?? { connectorId },
      );
      return undefined;
    }

    const evseConnectors = row.Evse?.Connectors ?? [];
    if (evseConnectors.length === 0) return undefined;
    const evseTypeId = row.Evse?.evseTypeId;
    if (evseTypeId == null) {
      this._logger.error(`EVSE type ID not found, cannot broadcast.`);
      return undefined;
    }

    return {
      row,
      locationId: OWN_LOCATION_OCPI_ID(location),
      evseTypeId,
      evseConnectors,
      // Tariffs with no OCPI id are left out (and logged): the valid ones still reach partners.
      tariffIds:
        ConnectorMapper.publishedTariffIds(row.id, row.tariffs) ??
        fallbackTariffIds ??
        [],
    };
  }
}
