// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

// @zetra/citrineos-base is ESM-only and Jest's CJS runtime cannot parse it: stub what the
// service uses.
jest.mock('@zetra/citrineos-base', () => ({
  UnauthorizedException: class UnauthorizedException extends Error {},
}));
// The mapper barrel pulls in the Koa server (ESM-only deps); the EVSE PUT does not map.
jest.mock('../../mapper/index', () => ({}));

import { Logger } from 'tslog';
import { LocationReceiverService } from '../LocationReceiverService';
import { UPSERT_EVSE_MUTATION } from '../../graphql/queries/evse.queries';
import { UPSERT_CONNECTOR_MUTATION } from '../../graphql/queries/connector.queries';
import { OcpiResponseStatusCode } from '../../model/OcpiResponse';

const URL_UID = 'FR*MIL*E1';
const tenantPartner = {
  id: 18,
  tenantId: 3,
  countryCode: 'FR',
  partyId: 'MIL',
} as any;

const evseBody = (uid: string) =>
  ({
    uid,
    evse_id: 'FR*MIL*E1',
    status: 'AVAILABLE',
    connectors: [],
    last_updated: new Date('2026-12-07T10:00:00.000Z'),
  }) as any;

describe('LocationReceiverService.putEvseByCountryPartyAndId', () => {
  let request: jest.Mock;
  let service: LocationReceiverService;

  beforeEach(() => {
    request = jest.fn((query: unknown) => {
      if (query === UPSERT_EVSE_MUTATION) {
        return Promise.resolve({
          insert_Evses_one: { id: 101, ocpiUid: URL_UID },
        });
      }
      // Location lookup, then the last_updated cascade
      return Promise.resolve({
        Locations: [{ id: 5, chargingPool: [{ id: 'st-1' }] }],
        update_Locations_by_pk: { id: 5 },
      });
    });
    service = new LocationReceiverService(new Logger({ type: 'hidden' }), {
      request,
    } as any);
  });

  it('rejects a body uid that differs from the URL evse_uid, without writing anything', async () => {
    const response = await service.putEvseByCountryPartyAndId(
      'FR',
      'MIL',
      'LOC1',
      URL_UID,
      evseBody('FR*MIL*E2'),
      tenantPartner,
    );

    expect(response?.status_code).toBe(
      OcpiResponseStatusCode.ClientInvalidOrMissingParameters,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('stores the EVSE under the URL evse_uid when the body matches', async () => {
    const response = await service.putEvseByCountryPartyAndId(
      'FR',
      'MIL',
      'LOC1',
      URL_UID,
      evseBody(URL_UID),
      tenantPartner,
    );

    expect(response?.status_code).not.toBe(
      OcpiResponseStatusCode.ClientInvalidOrMissingParameters,
    );
    const upsert = request.mock.calls.find(
      ([query]) => query === UPSERT_EVSE_MUTATION,
    );
    expect(upsert?.[1].object).toEqual(
      expect.objectContaining({ ocpiUid: URL_UID, stationId: 'st-1' }),
    );
  });
});

describe('LocationReceiverService.putConnectorByCountryPartyAndId', () => {
  const URL_CONNECTOR_ID = '1';
  let request: jest.Mock;
  let service: LocationReceiverService;

  beforeEach(() => {
    request = jest.fn((query: unknown) => {
      if (query === UPSERT_CONNECTOR_MUTATION) {
        return Promise.resolve({
          insert_Connectors_one: { id: 201, ocpiId: URL_CONNECTOR_ID },
        });
      }
      // EVSE lookup, tariff cleanup and the last_updated cascades
      return Promise.resolve({
        Evses: [
          {
            id: 101,
            ocpiUid: URL_UID,
            ChargingStation: { id: 'st-1', location: { id: 5 } },
          },
        ],
        update_Evses_by_pk: { id: 101 },
        update_Locations_by_pk: { id: 5 },
      });
    });
    service = new LocationReceiverService(new Logger({ type: 'hidden' }), {
      request,
    } as any);
  });

  const connectorBody = (id: string) =>
    ({
      id,
      standard: 'IEC_62196_T2',
      format: 'SOCKET',
      power_type: 'AC_3_PHASE',
      max_voltage: 400,
      max_amperage: 32,
      last_updated: new Date('2026-12-07T10:00:00.000Z'),
    }) as any;

  it('rejects a body id that differs from the URL connector_id, without writing anything', async () => {
    const response = await service.putConnectorByCountryPartyAndId(
      'FR',
      'MIL',
      'LOC1',
      URL_UID,
      URL_CONNECTOR_ID,
      connectorBody('2'),
      tenantPartner,
    );

    expect(response?.status_code).toBe(
      OcpiResponseStatusCode.ClientInvalidOrMissingParameters,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('stores the connector under the URL connector_id when the body matches', async () => {
    await service.putConnectorByCountryPartyAndId(
      'FR',
      'MIL',
      'LOC1',
      URL_UID,
      URL_CONNECTOR_ID,
      connectorBody(URL_CONNECTOR_ID),
      tenantPartner,
    );

    const upsert = request.mock.calls.find(
      ([query]) => query === UPSERT_CONNECTOR_MUTATION,
    );
    expect(upsert?.[1].object).toEqual(
      expect.objectContaining({ ocpiId: URL_CONNECTOR_ID, evseId: 101 }),
    );
  });
});
