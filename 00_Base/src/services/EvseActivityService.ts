// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { Service } from 'typedi';
import { ConnectorStatusEnum } from '@zetra/citrineos-base';
import { OcpiGraphqlClient } from '../graphql/OcpiGraphqlClient.js';
import { GET_CONNECTOR_RECENT_STATUSES_QUERY } from '../graphql/queries/statusNotification.queries.js';
import { GET_EVSE_LAST_ENDED_TRANSACTION_QUERY } from '../graphql/queries/transaction.queries.js';
import type {
  GetConnectorRecentStatusesQueryResult,
  GetConnectorRecentStatusesQueryVariables,
  GetEvseLastEndedTransactionQueryResult,
  GetEvseLastEndedTransactionQueryVariables,
} from '../graphql/operations.js';
import { EvseMapper } from '../mapper/LocationMapper.js';

/**
 * A car Occupied without a transaction for this long is BLOCKED. Shorter, it
 * is about to start charging (95% of 2.0.1 charges start within a minute of
 * the plug-in, prod dump 2026-11-23): AVAILABLE then CHARGING is one PATCH,
 * BLOCKED then CHARGING seconds apart would get a Gireve 2914. A car whose
 * charge ended since its plug-in is BLOCKED at once, whatever the time.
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

type Candidate = {
  stationId: string;
  /** Evses.id, as Transactions.evseId */
  evseId: number;
  /** OCPP evse number, as StatusNotifications.evseId */
  evseTypeId: number;
  connector: OccupiedConnector;
};

type PluggedIn = {
  /** our receive time of the plug-in (epoch ms), compared with now */
  at: number;
  /** the station's time of the plug-in (epoch ms), compared with endTime */
  stationAt: number;
};

export type BlockedConnectors = {
  /** DB ids of the connectors that are BLOCKED now */
  ids: Set<number>;
  /** when the next connector Occupied without a transaction turns BLOCKED */
  recheckAt?: Date;
};

/**
 * OCPP 2.0.1 reports Occupied whether a car charges, waits for its transaction
 * to start, or stays plugged in after its charge. Without a transaction, a car
 * there for more than PLUGGED_IN_BLOCKED_AFTER_MS, or whose charge ended since
 * it was plugged in, is BLOCKED for partners: the time it arrived comes from
 * the station history.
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
   * Connectors Occupied, on an EVSE without an active transaction, either
   * with no other status for more than PLUGGED_IN_BLOCKED_AFTER_MS (a car
   * still plugged in after its charge, or one whose transaction never
   * started), or with a transaction on the EVSE that ended since the plug-in
   * (a short charge: the car is not about to start one).
   *
   * Only those connectors cost a lookup in the status history, and only the
   * ones plugged in for less than the delay a second one for the last
   * transaction: a handful at any time, whatever the size of the request.
   */
  async findBlockedConnectors(
    stations: StationActivityInput[],
    now: Date = new Date(),
  ): Promise<BlockedConnectors> {
    const candidates: Candidate[] = stations.flatMap((station) => {
      const activeEvseIds = EvseMapper.activeTransactionEvseIds(station);
      return (station.evses ?? []).flatMap((evse) => {
        if (evse.id == null || evse.evseTypeId == null) return [];
        const evseId = evse.id;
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
            evseId,
            evseTypeId: evse.evseTypeId!,
            connector,
          }));
      });
    });

    const pluggedIn = await Promise.all(
      candidates.map((c) => this.pluggedInSince(c)),
    );
    const blockedBefore = now.getTime() - PLUGGED_IN_BLOCKED_AFTER_MS;
    const ids = new Set<number>();
    const recent: Array<{ candidate: Candidate; since: PluggedIn }> = [];
    candidates.forEach((candidate, i) => {
      const since = pluggedIn[i];
      if (since == null) return;
      if (since.at <= blockedBefore) ids.add(candidate.connector.id);
      else recent.push({ candidate, since });
    });

    const charged = await Promise.all(
      recent.map(({ candidate, since }) =>
        this.chargedSince(candidate, since.stationAt),
      ),
    );
    let recheckAt: number | undefined;
    recent.forEach(({ candidate, since }, i) => {
      if (charged[i]) ids.add(candidate.connector.id);
      else {
        const at = since.at + PLUGGED_IN_BLOCKED_AFTER_MS;
        recheckAt = Math.min(recheckAt ?? at, at);
      }
    });
    return {
      ids,
      ...(recheckAt != null && { recheckAt: new Date(recheckAt) }),
    };
  }

  /**
   * When the connector's current run of Occupied reports started, by our
   * clock and by the station's (ours when it gave none), or undefined when
   * the history does not show it Occupied (not BLOCKED, as before this check
   * existed).
   */
  private async pluggedInSince(
    candidate: Candidate,
  ): Promise<PluggedIn | undefined> {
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
      let first: (typeof history.StatusNotifications)[number] | undefined;
      for (const report of history.StatusNotifications) {
        if (report.connectorStatus !== ConnectorStatusEnum.Occupied) break;
        first = report;
      }
      if (!first) return undefined;
      const at = new Date(first.createdAt as string).getTime();
      if (Number.isNaN(at)) return undefined;
      const stationAt =
        first.timestamp != null
          ? new Date(first.timestamp as string).getTime()
          : NaN;
      return { at, stationAt: Number.isNaN(stationAt) ? at : stationAt };
    } catch (e) {
      this.logger.warn(
        `Cannot tell since when connector ${stationId}::${evseTypeId}::${connector.evseTypeConnectorId} is plugged in: not BLOCKED`,
        e,
      );
      return undefined;
    }
  }

  /**
   * Whether a transaction on the EVSE ended at or after the plug-in: the car
   * charged and stays plugged in. Both times are the station's. False when
   * the lookup fails: the 2-minute rule still applies.
   */
  private async chargedSince(
    candidate: Candidate,
    pluggedInAt: number,
  ): Promise<boolean> {
    const { stationId, evseId, evseTypeId } = candidate;
    try {
      const result = await this.ocpiGraphqlClient.request<
        GetEvseLastEndedTransactionQueryResult,
        GetEvseLastEndedTransactionQueryVariables
      >(GET_EVSE_LAST_ENDED_TRANSACTION_QUERY, { stationId, evseId });
      const endTime = result.Transactions[0]?.endTime;
      if (endTime == null) return false;
      const endedAt = new Date(endTime as string).getTime();
      return !Number.isNaN(endedAt) && endedAt >= pluggedInAt;
    } catch (e) {
      this.logger.warn(
        `Cannot tell whether a charge ended on EVSE ${stationId}::${evseTypeId} since its plug-in: BLOCKED after the delay only`,
        e,
      );
      return false;
    }
  }
}
