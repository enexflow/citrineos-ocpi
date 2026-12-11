// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { Service } from 'typedi';
import { ConnectorStatusEnum } from '@zetra/citrineos-base';
import { OcpiGraphqlClient } from '../graphql/OcpiGraphqlClient.js';
import { GET_CONNECTOR_STATUS_CHANGE_SINCE_QUERY } from '../graphql/queries/statusNotification.queries.js';
import type {
  GetConnectorStatusChangeSinceQueryResult,
  GetConnectorStatusChangeSinceQueryVariables,
} from '../graphql/operations.js';
import { EvseMapper } from '../mapper/LocationMapper.js';

/**
 * A station as the Locations queries select it for the EVSE status: running
 * and last ended transaction per EVSE, EVSEs with their connectors.
 */
export type StationActivityInput = {
  id: string;
  activeTransactions?: Array<{ evseId?: number | null }> | null;
  lastEndedTransactions?: Array<{
    evseId?: number | null;
    endTime?: string | null;
  }> | null;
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
   */
  async findBlockedConnectorIds(
    stations: StationActivityInput[],
  ): Promise<Set<number>> {
    const candidates = stations.flatMap((station) => {
      const activeEvseIds = EvseMapper.activeTransactionEvseIds(station);
      const lastEndByEvse = new Map<number, string>();
      for (const t of station.lastEndedTransactions ?? []) {
        if (t.evseId != null && t.endTime != null) {
          lastEndByEvse.set(t.evseId, t.endTime);
        }
      }
      return (station.evses ?? []).flatMap((evse) => {
        if (evse.id == null || evse.evseTypeId == null) return [];
        if (activeEvseIds.has(evse.id)) return [];
        const since = lastEndByEvse.get(evse.id);
        if (since == null) return [];
        return (evse.connectors ?? [])
          .filter(
            (c) =>
              c.status === ConnectorStatusEnum.Occupied &&
              c.id != null &&
              c.evseTypeConnectorId != null,
          )
          .map((c) => ({
            connectorDbId: c.id!,
            // StatusNotifications holds the OCPP numbers, not the DB ids
            variables: {
              stationId: station.id,
              evseId: evse.evseTypeId!,
              connectorId: c.evseTypeConnectorId!,
              since,
            },
          }));
      });
    });

    const blocked = await Promise.all(
      candidates.map(async ({ connectorDbId, variables }) => {
        try {
          const response = await this.ocpiGraphqlClient.request<
            GetConnectorStatusChangeSinceQueryResult,
            GetConnectorStatusChangeSinceQueryVariables
          >(GET_CONNECTOR_STATUS_CHANGE_SINCE_QUERY, variables);
          return response.StatusNotifications.length === 0
            ? connectorDbId
            : undefined;
        } catch (e) {
          // AVAILABLE, as before this check existed
          this.logger.warn(
            `Cannot tell whether connector ${connectorDbId} of ${variables.stationId} is still plugged in after its charge: not BLOCKED`,
            e,
          );
          return undefined;
        }
      }),
    );
    return new Set(blocked.filter((id): id is number => id !== undefined));
  }
}
