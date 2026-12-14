// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { gql } from 'graphql-request';

// Latest status reports of one connector, newest first: how long it has been
// Occupied without another status in between (plugged in since). createdAt is
// our receive time, compared with our clock; timestamp is the station's,
// compared with the end of a transaction (also the station's clock). evseId /
// connectorId are the OCPP 2.0.1 numbers (Evses.evseTypeId,
// Connectors.evseTypeConnectorId).
// StatusNotifications has no index but its primary key: run only for
// connectors Occupied without an active transaction.
export const GET_CONNECTOR_RECENT_STATUSES_QUERY = gql`
  query GetConnectorRecentStatuses(
    $stationId: String!
    $evseId: Int!
    $connectorId: Int!
    $limit: Int!
  ) {
    StatusNotifications(
      where: {
        stationId: { _eq: $stationId }
        evseId: { _eq: $evseId }
        connectorId: { _eq: $connectorId }
      }
      order_by: [{ createdAt: desc }, { id: desc }]
      limit: $limit
    ) {
      connectorStatus
      createdAt
      timestamp
    }
  }
`;
