// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { gql } from 'graphql-request';

// updatedAt of a pending row is when the push that produced its payload started (insert and
// refresh), so SUPERSEDE_PENDING_GIREVE_RETRY can compare push start times. The worker does
// not change it when it reschedules (the payload is unchanged); the claim function sets it to
// the claim time, which is still before any live push that starts after the claim.
export const FIND_GIREVE_RETRY_QUEUE = gql`
  query FindGireveRetryQueue(
    $moduleId: String!
    $partnerTenantPartnerId: Int!
    $resourceType: String!
    $resourceId: String!
  ) {
    GireveBroadcastRetryQueues(
      where: {
        moduleId: { _eq: $moduleId }
        partnerTenantPartnerId: { _eq: $partnerTenantPartnerId }
        resourceType: { _eq: $resourceType }
        resourceId: { _eq: $resourceId }
      }
      limit: 1
    ) {
      id
      status
      attemptCount
    }
  }
`;

export const INSERT_GIREVE_RETRY_QUEUE = gql`
  mutation InsertGireveRetryQueue(
    $id: uuid!
    $partnerTenantPartnerId: Int!
    $cpoCountryCode: String!
    $cpoPartyId: String!
    $moduleId: String!
    $interfaceRole: String!
    $httpMethod: String!
    $resourceType: String!
    $resourceId: String!
    $ocpiPath: String
    $payload: jsonb!
    $now: timestamptz!
    $pushStartedAt: timestamptz!
    $nextRetryAt: timestamptz!
    $lastError: String!
  ) {
    insert_GireveBroadcastRetryQueues_one(
      object: {
        id: $id
        partnerTenantPartnerId: $partnerTenantPartnerId
        cpoCountryCode: $cpoCountryCode
        cpoPartyId: $cpoPartyId
        moduleId: $moduleId
        interfaceRole: $interfaceRole
        httpMethod: $httpMethod
        resourceType: $resourceType
        resourceId: $resourceId
        ocpiPath: $ocpiPath
        payload: $payload
        status: "pending"
        attemptCount: 0
        nextRetryAt: $nextRetryAt
        lastError: $lastError
        createdAt: $now
        updatedAt: $pushStartedAt
      }
    ) {
      id
    }
  }
`;

export const UPDATE_GIREVE_RETRY_QUEUE = gql`
  mutation UpdateGireveRetryQueue(
    $id: uuid!
    $updatedAt: timestamptz!
    $nextRetryAt: timestamptz!
    $payload: jsonb!
    $ocpiPath: String
    $lastError: String!
    $attemptCount: Int!
  ) {
    update_GireveBroadcastRetryQueues_by_pk(
      pk_columns: { id: $id }
      _set: {
        payload: $payload
        ocpiPath: $ocpiPath
        attemptCount: $attemptCount
        nextRetryAt: $nextRetryAt
        lastError: $lastError
        status: "pending"
        sentAt: null
        updatedAt: $updatedAt
      }
    ) {
      id
    }
  }
`;

export const FETCH_DUE_GIREVE_RETRIES = gql`
  query FetchDueGireveRetries($now: timestamptz!, $limit: Int!) {
    GireveBroadcastRetryQueues(
      where: { status: { _eq: "pending" }, nextRetryAt: { _lte: $now } }
      order_by: { nextRetryAt: asc }
      limit: $limit
    ) {
      id
      partnerTenantPartnerId
      cpoCountryCode
      cpoPartyId
      moduleId
      interfaceRole
      httpMethod
      resourceType
      resourceId
      ocpiPath
      payload
      attemptCount
      nextRetryAt
    }
  }
`;

export const CLAIM_GIREVE_BROADCAST_RETRIES = gql`
  mutation ClaimGireveBroadcastRetries($batchLimit: Int!) {
    claim_gireve_broadcast_retries(args: { batch_limit: $batchLimit }) {
      id
      partnerTenantPartnerId
      cpoCountryCode
      cpoPartyId
      moduleId
      interfaceRole
      httpMethod
      resourceType
      resourceId
      ocpiPath
      payload
      attemptCount
      nextRetryAt
    }
  }
`;

export const RELEASE_STALE_GIREVE_RETRY_LOCKS = gql`
  mutation ReleaseStaleGireveRetryLocks($staleBefore: timestamptz!) {
    update_GireveBroadcastRetryQueues(
      where: { status: { _eq: "processing" }, lockedAt: { _lt: $staleBefore } }
      _set: { status: "pending", lockedAt: null, updatedAt: $staleBefore }
    ) {
      affected_rows
    }
  }
`;

export const MARK_GIREVE_RETRY_SENT = gql`
  mutation MarkGireveRetrySent($id: uuid!, $sentAt: timestamptz!) {
    update_GireveBroadcastRetryQueues(
      where: { id: { _eq: $id }, status: { _eq: "processing" } }
      _set: {
        status: "sent"
        sentAt: $sentAt
        lastError: null
        lockedAt: null
        updatedAt: $sentAt
      }
    ) {
      affected_rows
    }
  }
`;

// A live push of the same resource succeeded: the pending payload is older, so replaying it
// would overwrite the newer state at the partner. Only pending rows: a processing row is being
// replayed by the worker right now and is settled by markSent/reschedule. Not covered: that
// in-flight replay can still reach the partner after the live push and overwrite it.
// Only rows whose payload comes from a push that started before this one ($pushStartedAt):
// a later row holds a newer failed push (e.g. COMPLETED) and must stay, even if this mutation
// lands late. The row is marked "superseded", never "sent": it was not delivered, and sentAt
// stays null (a refreshed row has its sentAt cleared).
// Also rows with updatedAt after $legacyFutureCutoff (now + 60 s): before this code, reschedule
// set updatedAt = nextRetryAt (up to 24 h ahead). No code writes a future updatedAt any more,
// so such a row predates the deploy and holds an old payload. Can go once those rows are gone.
export const SUPERSEDE_PENDING_GIREVE_RETRY = gql`
  mutation SupersedePendingGireveRetry(
    $moduleId: String!
    $partnerTenantPartnerId: Int!
    $resourceType: String!
    $resourceId: String!
    $pushStartedAt: timestamptz!
    $legacyFutureCutoff: timestamptz!
    $now: timestamptz!
  ) {
    update_GireveBroadcastRetryQueues(
      where: {
        moduleId: { _eq: $moduleId }
        partnerTenantPartnerId: { _eq: $partnerTenantPartnerId }
        resourceType: { _eq: $resourceType }
        resourceId: { _eq: $resourceId }
        status: { _eq: "pending" }
        _or: [
          { updatedAt: { _lte: $pushStartedAt } }
          { updatedAt: { _gt: $legacyFutureCutoff } }
        ]
      }
      _set: {
        status: "superseded"
        lastError: "superseded by a newer live push"
        lockedAt: null
        updatedAt: $now
      }
    ) {
      affected_rows
    }
  }
`;

// updatedAt is left as is: the payload does not change, and SUPERSEDE_PENDING_GIREVE_RETRY
// compares it with the start of a live push.
export const RESCHEDULE_GIREVE_RETRY = gql`
  mutation RescheduleGireveRetry(
    $id: uuid!
    $attemptCount: Int!
    $nextRetryAt: timestamptz!
    $lastError: String!
  ) {
    update_GireveBroadcastRetryQueues(
      where: { id: { _eq: $id }, status: { _eq: "processing" } }
      _set: {
        status: "pending"
        attemptCount: $attemptCount
        nextRetryAt: $nextRetryAt
        lastError: $lastError
        lockedAt: null
      }
    ) {
      affected_rows
    }
  }
`;
