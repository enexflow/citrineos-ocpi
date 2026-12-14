// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { Service } from 'typedi';
import { ConnectorStatusEnum } from '@zetra/citrineos-base';
import { OcpiGraphqlClient } from '../graphql/OcpiGraphqlClient.js';
import { GET_CONNECTOR_RECENT_STATUSES_QUERY } from '../graphql/queries/statusNotification.queries.js';
import type {
  GetConnectorRecentStatusesQueryResult,
  GetConnectorRecentStatusesQueryVariables,
} from '../graphql/operations.js';
import { EvseMapper } from '../mapper/LocationMapper.js';

/**
 * A car Occupied without a transaction for this long is BLOCKED. Shorter, it
 * is about to start charging (95% of 2.0.1 charges start within a minute of
 * the plug-in, prod dump 2026-11-23): AVAILABLE then CHARGING is one PATCH,
 * BLOCKED then CHARGING seconds apart would get a Gireve 2914.
 */
export const PLUGGED_IN_BLOCKED_AFTER_MS = 2 * 60_000;

/**
 * Status reports read per connector. Stations repeat Occupied every 15 min
 * (TriggerMessage): when all of them are Occupied the car has been there at
 * least since the oldest one, far more than the delay.
 */
const STATUS_HISTORY_LIMIT = 20;

/**
 * A station as the Locations queries select it for the EVSE status: running
 * transactions, EVSEs with their connectors.
 */
export type StationActivityInput = {
  id: string;
  activeTransactions?: Array<{ evseId?: number | null }> | null;
  evses?: Array<{
    id?: number | null;
    evseTypeId?: number | null;
    connectors?: Array<{
      id?: number | null;
      evseTypeConnectorId?: number | null;
      status?: string | null;
    }> | null;
  }> | null;
};

type OccupiedConnector = { id: number; evseTypeConnectorId: number };

export type BlockedConnectors = {
  /** DB ids of the connectors that are BLOCKED now */
  ids: Set<number>;
  /** when the next connector Occupied without a transaction turns BLOCKED */
  recheckAt?: Date;
};

/**
 * OCPP 2.0.1 reports Occupied whether a car charges, waits for its transaction
 * to start, or stays plugged in after its charge. Without a transaction, a car
 * there for more than PLUGGED_IN_BLOCKED_AFTER_MS is BLOCKED for partners: the
 * time it arrived comes from the station history.
 */
@Service()
export class EvseActivityService {
  constructor(
    readonly logger: Logger<ILogObj>,
    readonly ocpiGraphqlClient: OcpiGraphqlClient,
  ) {}

  /** Connectors (DB ids) BLOCKED now: see findBlockedConnectors. */
  async findBlockedConnectorIds(
    stations: StationActivityInput[],
    now: Date = new Date(),
  ): Promise<Set<number>> {
    return (await this.findBlockedConnectors(stations, now)).ids;
  }

  /**
   * Connectors Occupied, on an EVSE without an active transaction, with no
   * other status for more than PLUGGED_IN_BLOCKED_AFTER_MS: a car still
   * plugged in after its charge, or one whose transaction never started.
   *
   * Only those connectors cost a lookup in the status history: a handful at
   * any time, whatever the size of the request.
   */
  async findBlockedConnectors(
    stations: StationActivityInput[],
    now: Date = new Date(),
  ): Promise<BlockedConnectors> {
    const candidates = stations.flatMap((station) => {
      const activeEvseIds = EvseMapper.activeTransactionEvseIds(station);
      return (station.evses ?? []).flatMap((evse) => {
        if (evse.id == null || evse.evseTypeId == null) return [];
        if (activeEvseIds.has(evse.id)) return [];
        return (evse.connectors ?? [])
          .filter(
            (c): c is OccupiedConnector =>
              c.status === ConnectorStatusEnum.Occupied &&
              c.id != null &&
              c.evseTypeConnectorId != null,
          )
          .map((connector) => ({
            stationId: station.id,
            evseTypeId: evse.evseTypeId!,
            connector,
          }));
      });
    });

    const pluggedInSince = await Promise.all(
      candidates.map((c) => this.pluggedInSince(c)),
    );
    const blockedBefore = now.getTime() - PLUGGED_IN_BLOCKED_AFTER_MS;
    const ids = new Set<number>();
    let recheckAt: number | undefined;
    candidates.forEach((c, i) => {
      const since = pluggedInSince[i];
      if (since == null) return;
      if (since <= blockedBefore) ids.add(c.connector.id);
      else {
        const at = since + PLUGGED_IN_BLOCKED_AFTER_MS;
        recheckAt = Math.min(recheckAt ?? at, at);
      }
    });
    return {
      ids,
      ...(recheckAt != null && { recheckAt: new Date(recheckAt) }),
    };
  }

  /**
   * When the connector's current run of Occupied reports started (epoch ms),
   * or undefined when the history does not show it Occupied (not BLOCKED, as
   * before this check existed).
   */
  private async pluggedInSince(candidate: {
    stationId: string;
    evseTypeId: number;
    connector: OccupiedConnector;
  }): Promise<number | undefined> {
    const { stationId, evseTypeId, connector } = candidate;
    try {
      const history = await this.ocpiGraphqlClient.request<
        GetConnectorRecentStatusesQueryResult,
        GetConnectorRecentStatusesQueryVariables
      >(GET_CONNECTOR_RECENT_STATUSES_QUERY, {
        // StatusNotifications holds the OCPP numbers, not the DB ids
        stationId,
        evseId: evseTypeId,
        connectorId: connector.evseTypeConnectorId,
        limit: STATUS_HISTORY_LIMIT,
      });
      let since: number | undefined;
      for (const report of history.StatusNotifications) {
        if (report.connectorStatus !== ConnectorStatusEnum.Occupied) break;
        since = new Date(report.createdAt as string).getTime();
      }
      return since != null && !Number.isNaN(since) ? since : undefined;
    } catch (e) {
      this.logger.warn(
        `Cannot tell since when connector ${stationId}::${evseTypeId}::${connector.evseTypeConnectorId} is plugged in: not BLOCKED`,
        e,
      );
      return undefined;
    }
  }
}
