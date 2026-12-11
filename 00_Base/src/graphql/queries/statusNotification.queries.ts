// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { gql } from 'graphql-request';

// Has the connector reported anything but Occupied since $since? Tells a car
// still plugged in after its transaction ended (BLOCKED) from one plugged in
// after that (AVAILABLE until its transaction starts). evseId / connectorId are
// the OCPP 2.0.1 numbers (Evses.evseTypeId, Connectors.evseTypeConnectorId).
// StatusNotifications has no index but its primary key: run only for
// connectors Occupied without an active transaction.
export const GET_CONNECTOR_STATUS_CHANGE_SINCE_QUERY = gql`
  query GetConnectorStatusChangeSince(
    $stationId: String!
    $evseId: Int!
    $connectorId: Int!
    $since: timestamptz!
  ) {
    StatusNotifications(
      where: {
        stationId: { _eq: $stationId }
        evseId: { _eq: $evseId }
        connectorId: { _eq: $connectorId }
        connectorStatus: { _neq: "Occupied" }
        timestamp: { _gt: $since }
      }
      limit: 1
    ) {
      id
    }
  }
`;
