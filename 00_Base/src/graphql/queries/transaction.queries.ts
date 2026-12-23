// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { gql } from 'graphql-request';

export const GET_TRANSACTIONS_QUERY = gql`
  query GetTransactions(
    $offset: Int
    $limit: Int
    $where: Transactions_bool_exp!
  ) {
    Transactions_aggregate(where: $where) {
      aggregate {
        count
      }
    }
    Transactions(
      offset: $offset
      limit: $limit
      order_by: { createdAt: asc }
      where: $where
    ) {
      tenant: Tenant {
        countryCode
        partyId
      }
      id
      stationId
      transactionId
      isActive
      chargingState
      timeSpentCharging
      totalKwh
      meterStart
      stoppedReason
      remoteStartId
      totalCost
      startTime
      endTime
      createdAt
      updatedAt
      evseId
      connectorId
      locationId
      authorizationId
      tariffId
      transactionEvents: TransactionEvents {
        id
        eventType
        EvseType {
          id
        }
        transactionInfo
      }
      startTransaction: StartTransaction {
        timestamp
      }
      stopTransaction: StopTransaction {
        timestamp
      }
      meterValues: MeterValues {
        timestamp
        sampledValue
      }
    }
  }
`;

// Session broadcast: the full transaction, by primary key. The OCPP transactionId is only
// unique per station, so looking it up could load another station's row.
export const GET_TRANSACTION_FOR_BROADCAST_QUERY = gql`
  query GetTransactionForBroadcast($id: Int!) {
    Transactions(where: { id: { _eq: $id } }) {
      tenant: Tenant {
        countryCode
        partyId
      }
      id
      stationId
      transactionId
      isActive
      chargingState
      timeSpentCharging
      totalKwh
      meterStart
      stoppedReason
      remoteStartId
      totalCost
      startTime
      endTime
      createdAt
      updatedAt
      evseId
      connectorId
      locationId
      authorizationId
      tariffId
      authorization: Authorization {
        id
        idToken
        idTokenType
        additionalInfo
        status
        realTimeAuth
        language1
        createdAt
        updatedAt
        groupAuthorization: GroupAuthorization {
          idToken
        }
        tenants {
          tenant {
            countryCode
            partyId
          }
        }
        tenantPartner: TenantPartner {
          id
          countryCode
          partyId
          partnerProfileOCPI
          tenant: Tenant {
            id
            countryCode
            partyId
          }
        }
        roamingPartnerId
        ocpiAuthMethod
        ocpiAuthReference
        roamingPartner: RoamingPartner {
          id
          countryCode
          partyId
        }
      }
      chargingStation: ChargingStation {
        id
        isOnline
        protocol
      }
      transactionEvents: TransactionEvents {
        id
        eventType
        EvseType {
          id
        }
        transactionInfo
      }
      startTransaction: StartTransaction {
        timestamp
      }
      stopTransaction: StopTransaction {
        timestamp
      }
      meterValues: MeterValues {
        timestamp
        sampledValue
      }
    }
  }
`;

// OCPI Session ids carry Transactions.id (see util/OcpiObjectId.ts): look the transaction
// up by primary key, within the tenant the session id belongs to.
export const GET_TRANSACTION_BY_ID_QUERY = gql`
  query GetTransactionById($id: Int!, $tenantId: Int!) {
    Transactions(where: { id: { _eq: $id }, tenantId: { _eq: $tenantId } }) {
      id
      transactionId
      isActive
      authorization: Authorization {
        tenantPartner: TenantPartner {
          id
          countryCode
          partyId
        }
        roamingPartner: RoamingPartner {
          id
          countryCode
          partyId
        }
      }
      chargingStation: ChargingStation {
        id
        isOnline
        protocol
      }
    }
  }
`;

// Locations push: the station and EVSE of a transaction, whose start or end
// changes the EVSE status (the Transactions UPDATE notification carries changed
// columns only).
export const GET_TRANSACTION_EVSE_QUERY = gql`
  query GetTransactionEvse($id: Int!) {
    Transactions_by_pk(id: $id) {
      id
      stationId
      evseId
      isActive
    }
  }
`;

// EVSE status: when the last transaction of an EVSE ended, to tell a car that
// charged and stays plugged in (BLOCKED at once) from one that just arrived
// (EvseActivityService). evseId is the DB id. stationId first: the only index
// is (stationId, transactionId).
export const GET_EVSE_LAST_ENDED_TRANSACTION_QUERY = gql`
  query GetEvseLastEndedTransaction($stationId: String!, $evseId: Int!) {
    Transactions(
      where: {
        stationId: { _eq: $stationId }
        evseId: { _eq: $evseId }
        isActive: { _eq: false }
        endTime: { _is_null: false }
      }
      order_by: { endTime: desc }
      limit: 1
    ) {
      endTime
    }
  }
`;

// Transaction-end catch-up: roaming transactions (token owned by a partner) that ended in a
// window, oldest first, one page at a time. Paired with FIND_CDRS_BY_TRANSACTION_IDS_QUERY to
// find the ones that have no CDR row yet (Hasura has no Transactions -> Cdrs relationship).
export const FIND_ENDED_ROAMING_TRANSACTIONS_QUERY = gql`
  query FindEndedRoamingTransactions(
    $from: timestamptz!
    $to: timestamptz!
    $limit: Int!
    $offset: Int!
  ) {
    Transactions(
      where: {
        isActive: { _eq: false }
        endTime: { _gte: $from, _lte: $to }
        Authorization: { tenantPartnerId: { _is_null: false } }
      }
      order_by: [{ endTime: asc }, { id: asc }]
      limit: $limit
      offset: $offset
    ) {
      id
      endTime
      authorization: Authorization {
        tenantPartnerId
      }
    }
  }
`;

export const FIND_CDRS_BY_TRANSACTION_IDS_QUERY = gql`
  query FindCdrsByTransactionIds($transactionIds: [Int!]!) {
    Cdrs(where: { transactionId: { _in: $transactionIds } }) {
      transactionId
      toTenantPartnerId
    }
  }
`;
