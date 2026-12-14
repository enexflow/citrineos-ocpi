// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { Service } from 'typedi';
import { ConnectorStatusEnum } from '@zetra/citrineos-base';
import { OcpiGraphqlClient } from '../graphql/OcpiGraphqlClient.js';
import { GET_CONNECTOR_STATUS_CHANGE_SINCE_QUERY } from '../graphql/queries/statusNotification.queries.js';
import { GET_EVSE_LAST_ENDED_TRANSACTION_QUERY } from '../graphql/queries/transaction.queries.js';
import type {
  GetConnectorStatusChangeSinceQueryResult,
  GetConnectorStatusChangeSinceQueryVariables,
  GetEvseLastEndedTransactionQueryResult,
  GetEvseLastEndedTransactionQueryVariables,
} from '../graphql/operations.js';
import { EvseMapper } from '../mapper/LocationMapper.js';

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

/**
 * OCPP 2.0.1 reports Occupied whether a car charges, waits for its transaction
 * to start, or stays plugged in after its charge. Only the last one is BLOCKED
 * for partners: it is told apart from the second by the station history.
 */
@Service()
export class EvseActivityService {
  constructor(
    readonly logger: Logger<ILogObj>,
    readonly ocpiGraphqlClient: OcpiGraphqlClient,
  ) {}

  /**
   * Connectors (DB ids) still Occupied by the car of their EVSE's last
   * transaction: Occupied, no active transaction on the EVSE, and no other
   * status reported since that transaction ended. A car plugged in after an
   * unplug (Available) is not blocked: its transaction is about to start.
   *
   * Only those EVSEs cost a lookup (last ended transaction, then the status
   * history): a handful at any time, whatever the size of the request.
   */
  async findBlockedConnectorIds(
    stations: StationActivityInput[],
  ): Promise<Set<number>> {
    const candidates = stations.flatMap((station) => {
      const activeEvseIds = EvseMapper.activeTransactionEvseIds(station);
      return (station.evses ?? []).flatMap((evse) => {
        if (evse.id == null || evse.evseTypeId == null) return [];
        if (activeEvseIds.has(evse.id)) return [];
        const occupied = (evse.connectors ?? []).filter(
          (c): c is OccupiedConnector =>
            c.status === ConnectorStatusEnum.Occupied &&
            c.id != null &&
            c.evseTypeConnectorId != null,
        );
        if (occupied.length === 0) return [];
        return [
          {
            stationId: station.id,
            evseDbId: evse.id,
            evseTypeId: evse.evseTypeId,
            occupied,
          },
        ];
      });
    });

    const blocked = await Promise.all(
      candidates.map((c) => this.blockedConnectorsOfEvse(c)),
    );
    return new Set(blocked.flat());
  }

  private async blockedConnectorsOfEvse(evse: {
    stationId: string;
    evseDbId: number;
    evseTypeId: number;
    occupied: OccupiedConnector[];
  }): Promise<number[]> {
    try {
      const last = await this.ocpiGraphqlClient.request<
        GetEvseLastEndedTransactionQueryResult,
        GetEvseLastEndedTransactionQueryVariables
      >(GET_EVSE_LAST_ENDED_TRANSACTION_QUERY, {
        stationId: evse.stationId,
        evseId: evse.evseDbId,
      });
      const since = last.Transactions[0]?.endTime as string | null | undefined;
      // no charge on this EVSE yet: the car waits for its first transaction
      if (since == null) return [];

      const stillPluggedIn = await Promise.all(
        evse.occupied.map(async (connector) => {
          const history = await this.ocpiGraphqlClient.request<
            GetConnectorStatusChangeSinceQueryResult,
            GetConnectorStatusChangeSinceQueryVariables
          >(GET_CONNECTOR_STATUS_CHANGE_SINCE_QUERY, {
            // StatusNotifications holds the OCPP numbers, not the DB ids
            stationId: evse.stationId,
            evseId: evse.evseTypeId,
            connectorId: connector.evseTypeConnectorId,
            since,
          });
          return history.StatusNotifications.length === 0 ? [connector.id] : [];
        }),
      );
      return stillPluggedIn.flat();
    } catch (e) {
      // AVAILABLE, as before this check existed
      this.logger.warn(
        `Cannot tell whether EVSE ${evse.stationId}::${evse.evseTypeId} is still plugged in after its charge: not BLOCKED`,
        e,
      );
      return [];
    }
  }
}
