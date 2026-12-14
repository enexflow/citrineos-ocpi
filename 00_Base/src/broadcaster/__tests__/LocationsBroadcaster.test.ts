// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * LocationsBroadcaster — CPO-side outbound push for locations/EVSEs/connectors.
 *
 * IMPORTANT: most of this broadcaster is currently unreachable. As of this
 * commit, 03_Modules/Locations/src/index.ts has the broadcast calls commented
 * out in handleLocationInsert (:120), handleLocationUpdate (:155),
 * handleChargingStationUpdate (:176), handleEvseInsert (:202),
 * handleEvseUpdate (:243), handleConnectorInsert (:273) and the
 * broadcastPatchConnector branch of handleConnectorUpdate (:357).
 *
 * Only three paths are live:
 *   - broadcastPatchEvseStatus            (handleConnectorUpdate, isStatusChanged)
 *   - broadcastPatchConnectorTariffs      (non-Gireve partners)
 *   - broadcastPatchConnectorTariffsGireve (Gireve partners only)
 *
 * The "live paths" block below is the coverage that matters. The
 * "currently unwired" block keeps the dead methods honest so they don't rot
 * before someone re-enables them — do NOT read it as end-to-end coverage.
 */

jest.mock('@zetra/citrineos-base', () => ({
  HttpMethod: {
    Get: 'GET',
    Post: 'POST',
    Put: 'PUT',
    Patch: 'PATCH',
    Delete: 'DELETE',
  },
  HttpHeader: { Authorization: 'Authorization' },
}));

// LocationsBroadcaster calls STATIC mapper methods (unlike Session/Cdr broadcasters,
// which take injected mapper instances), so the barrel stub needs static fns.
// Stubbing it also avoids the json-schema-faker import chain.
jest.mock('../../mapper/index', () => ({
  LocationMapper: {
    fromGraphql: jest.fn(),
    fromPartialGraphql: jest.fn(),
  },
  EvseMapper: {
    fromGraphql: jest.fn(),
    fromPartialGraphql: jest.fn(),
    mapEvseStatusFromConnectors: jest.fn(),
  },
  ConnectorMapper: {
    fromGraphql: jest.fn(),
    fromPartialGraphql: jest.fn(),
  },
}));

jest.mock('../../util/helpers', () => ({
  // Same convention as GireveBroadcastRetry.test.ts: FR/007 is Gireve.
  isGirevePartner: jest.fn(
    ({ countryCode, partyId }: { countryCode?: string; partyId?: string }) =>
      countryCode === 'FR' && partyId === '007',
  ),
}));

import { LocationsBroadcaster } from '../LocationsBroadcaster.js';
import { EvseStatusPushState } from '../../services/EvseStatusPushState.js';
import { ModuleId } from '../../model/ModuleId.js';
import { InterfaceRole } from '../../model/InterfaceRole.js';
import { HttpMethod } from '@zetra/citrineos-base';
import {
  ConnectorMapper,
  EvseMapper,
  LocationMapper,
} from '../../mapper/index.js';

const GIREVE_PARTNER = { id: 7, countryCode: 'FR', partyId: '007' } as any;
const NORMAL_PARTNER = { id: 1, countryCode: 'DE', partyId: 'EVP' } as any;

const tenant = { countryCode: 'FR', partyId: 'ZET' } as any;

describe('LocationsBroadcaster', () => {
  let broadcaster: LocationsBroadcaster;
  let mockLogger: any;
  let mockLocationsClientApi: { broadcastToClients: jest.Mock };

  /** Pull the params of the Nth recorded broadcastToClients call. */
  const callArg = (n = 0) =>
    mockLocationsClientApi.broadcastToClients.mock.calls[n][0];

  beforeEach(() => {
    jest.clearAllMocks();
    mockLogger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    mockLocationsClientApi = {
      broadcastToClients: jest.fn().mockResolvedValue([]),
    };

    broadcaster = new LocationsBroadcaster(
      mockLogger,
      {} as any, // credentialsService — unused by these methods
      mockLocationsClientApi as any,
      new EvseStatusPushState(),
    );
  });

  // ===========================================================================
  // LIVE PATHS — these are actually reachable from LocationsModule today
  // ===========================================================================

  describe('broadcastPatchEvseStatus (live: handleConnectorUpdate, isStatusChanged)', () => {
    const evseDto = { stationId: 'ST1', evseTypeId: 3 } as any;
    const locationOcpiId = 'FR*ZET*P000042';
    const lastUpdated = new Date('2026-01-01T10:00:00Z');

    it('PATCHes the EVSE with only status + last_updated', async () => {
      await broadcaster.broadcastPatchEvseStatus(
        tenant,
        evseDto,
        lastUpdated,
        locationOcpiId,
        'AVAILABLE' as any,
      );

      expect(callArg()).toEqual(
        expect.objectContaining({
          cpoCountryCode: 'FR',
          cpoPartyId: 'ZET',
          moduleId: ModuleId.Locations,
          interfaceRole: InterfaceRole.RECEIVER,
          httpMethod: HttpMethod.Patch,
          path: '/FR/ZET/FR*ZET*P000042/ST1::3', // UID_FORMAT = `${stationId}::${evseTypeId}`
          body: { status: 'AVAILABLE', last_updated: lastUpdated },
        }),
      );
    });

    it('sends to every partner that does not hold the status yet, Gireve or not', async () => {
      await broadcaster.broadcastPatchEvseStatus(
        tenant,
        evseDto,
        lastUpdated,
        locationOcpiId,
        'CHARGING' as any,
      );

      const filter = callArg().partnerFilter!;
      expect(filter(GIREVE_PARTNER)).toBe(true);
      expect(filter(NORMAL_PARTNER)).toBe(true);
    });

    it('throws when the location id is empty', async () => {
      await expect(
        broadcaster.broadcastPatchEvseStatus(
          tenant,
          evseDto,
          lastUpdated,
          '',
          'AVAILABLE' as any,
        ),
      ).rejects.toThrow('Location ID missing in EVSE data');
      expect(mockLocationsClientApi.broadcastToClients).not.toHaveBeenCalled();
    });

    it('swallows a broadcast failure and logs it', async () => {
      mockLocationsClientApi.broadcastToClients.mockRejectedValueOnce(
        new Error('partner 500'),
      );

      await expect(
        broadcaster.broadcastPatchEvseStatus(
          tenant,
          evseDto,
          lastUpdated,
          locationOcpiId,
          'AVAILABLE' as any,
        ),
      ).resolves.toBe(false);
      expect(mockLogger.error).toHaveBeenCalled();
    });

    // Gireve allows one request per minute per EVSE (2914 TOO_MANY_REQUESTS)
    describe('no PATCH to a partner that holds the status already', () => {
      const send = (status: string, evse = evseDto) =>
        broadcaster.broadcastPatchEvseStatus(
          tenant,
          evse,
          lastUpdated,
          locationOcpiId,
          status as any,
        );
      type Answer = { status_code: number } | Error;

      /**
       * broadcastToClients over Gireve and another partner, as BaseClientApi
       * runs it: partnerFilter, then each partner's answer (an Error is a
       * failed request, left out of the responses).
       */
      const partners = (
        answer: (partner: { id: number }, call: number) => Answer = () => ({
          status_code: 1000,
        }),
      ) => {
        let call = 0;
        mockLocationsClientApi.broadcastToClients.mockImplementation(
          async (params: any) => {
            const responses: unknown[] = [];
            for (const partner of [GIREVE_PARTNER, NORMAL_PARTNER]) {
              if (params.partnerFilter && !params.partnerFilter(partner))
                continue;
              const a = answer(partner, call);
              if (a instanceof Error) {
                params.onRequestFailed?.(partner);
                continue;
              }
              responses.push(a);
              params.onRequestSucceeded?.(partner, a);
            }
            call++;
            return responses;
          },
        );
      };
      it('reaches each partner once per status change', async () => {
        const reached: string[] = [];
        partners((partner) => {
          reached.push(`${partner.id}`);
          return { status_code: 1000 };
        });

        await send('AVAILABLE');
        await send('AVAILABLE');
        await send('CHARGING');
        await send('CHARGING');
        await send('AVAILABLE');

        expect(reached).toEqual(['7', '1', '7', '1', '7', '1']);
      });

      it('keeps one last status per EVSE', async () => {
        const reached: string[] = [];
        partners((partner) => {
          reached.push(`${partner.id}`);
          return { status_code: 1000 };
        });

        await send('CHARGING');
        await send('CHARGING', { stationId: 'ST1', evseTypeId: 4 } as any);

        expect(reached).toEqual(['7', '1', '7', '1']);
      });

      it('sends again only to the partner that refused (2914), not to the one up to date', async () => {
        const reached: string[] = [];
        partners((partner, call) => {
          reached.push(`${call}:${partner.id}`);
          return partner.id === GIREVE_PARTNER.id && call === 0
            ? { status_code: 2914 }
            : { status_code: 1000 };
        });

        expect(await send('CHARGING')).toBe(false);
        expect(await send('CHARGING')).toBe(true);
        await send('CHARGING');

        expect(reached).toEqual(['0:7', '0:1', '1:7']);
      });

      it('sends again only to the partner whose request failed', async () => {
        const reached: string[] = [];
        partners((partner, call) => {
          reached.push(`${call}:${partner.id}`);
          return partner.id === NORMAL_PARTNER.id && call === 0
            ? new Error('ECONNRESET')
            : { status_code: 1000 };
        });

        expect(await send('BLOCKED')).toBe(false);
        expect(await send('BLOCKED')).toBe(true);

        expect(reached).toEqual(['0:7', '0:1', '1:1']);
      });

      it('sends again to everyone when the broadcast itself failed', async () => {
        const reached: string[] = [];
        partners((partner) => {
          reached.push(`${partner.id}`);
          return { status_code: 1000 };
        });
        mockLocationsClientApi.broadcastToClients.mockRejectedValueOnce(
          new Error('hasura down'),
        );

        expect(await send('CHARGING')).toBe(false);
        expect(await send('CHARGING')).toBe(true);

        expect(reached).toEqual(['7', '1']);
      });

      it('nothing to send: acknowledged', async () => {
        partners();
        await send('CHARGING');

        expect(await send('CHARGING')).toBe(true);
      });

      it('after a Gireve tariff PATCH, the same status goes to the other partners only', async () => {
        const reached: string[] = [];
        partners((partner) => {
          reached.push(`${partner.id}`);
          return { status_code: 1000 };
        });
        (ConnectorMapper.fromGraphql as jest.Mock).mockImplementation(
          (c: any) => ({ id: String(c.id), standard: 'IEC_62196_T2' }),
        );

        // same EVSE path as the status PATCH (ST1::3)
        await broadcaster.broadcastPatchConnectorTariffsGireve(
          tenant,
          locationOcpiId,
          'ST1',
          3,
          [{ id: 9, evseId: 3 } as any],
          9,
          ['T1'],
          lastUpdated,
          'CHARGING' as any,
        );
        await send('CHARGING');

        expect(reached).toEqual(['7', '1']);
      });
    });
  });

  describe('broadcastPatchConnectorTariffs (live: non-Gireve partners only)', () => {
    const lastUpdated = new Date('2026-01-01T10:00:00Z');

    it('PATCHes the CONNECTOR with the OCPI-spec tariff body', async () => {
      await broadcaster.broadcastPatchConnectorTariffs(
        tenant,
        'LOC1',
        'ST1',
        3,
        9,
        ['T1', 'T2'],
        lastUpdated,
      );

      expect(callArg()).toEqual(
        expect.objectContaining({
          httpMethod: HttpMethod.Patch,
          path: '/FR/ZET/LOC1/ST1::3/9', // connector-level path
          body: { tariff_ids: ['T1', 'T2'], last_updated: lastUpdated },
        }),
      );
    });

    it('excludes Gireve partners via partnerFilter', async () => {
      await broadcaster.broadcastPatchConnectorTariffs(
        tenant,
        'LOC1',
        'ST1',
        3,
        9,
        ['T1'],
        lastUpdated,
      );

      const filter = callArg().partnerFilter!;
      expect(filter(GIREVE_PARTNER)).toBe(false);
      expect(filter(NORMAL_PARTNER)).toBe(true);
    });
  });

  describe('broadcastPatchConnectorTariffsGireve (live: Gireve partners only)', () => {
    const lastUpdated = new Date('2026-01-01T10:00:00Z');
    const connectorA = { id: 9, evseId: 3, ocpiId: 'C9' } as any;
    const connectorB = { id: 10, evseId: 3, ocpiId: null } as any;

    beforeEach(() => {
      (ConnectorMapper.fromGraphql as jest.Mock).mockImplementation(
        (c: any) => ({
          id: String(c.id),
          standard: 'IEC_62196_T2',
        }),
      );
    });

    it('PATCHes the EVSE (not the connector) with status + all connectors', async () => {
      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [connectorA, connectorB],
        9,
        ['T1'],
        lastUpdated,
        'AVAILABLE' as any,
      );

      const arg = callArg();
      expect(arg.httpMethod).toBe(HttpMethod.Patch);
      expect(arg.path).toBe('/FR/ZET/LOC1/ST1::3'); // EVSE-level — no connector segment
      expect(arg.body).toEqual(
        expect.objectContaining({
          status: 'AVAILABLE',
          last_updated: lastUpdated,
        }),
      );
      expect(arg.body.connectors).toHaveLength(2);
    });

    it('sends the EVSE status it is given, not one from the connectors only', async () => {
      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [connectorA, connectorB],
        9,
        ['T1'],
        lastUpdated,
        'BLOCKED' as any,
      );

      expect(callArg().body.status).toBe('BLOCKED');
      expect(EvseMapper.mapEvseStatusFromConnectors).not.toHaveBeenCalled();
    });

    it('attaches the new tariff_ids to the changed connector only', async () => {
      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [connectorA, connectorB],
        9,
        ['T1'],
        lastUpdated,
        'AVAILABLE' as any,
      );

      const connectors = callArg().body.connectors;
      const changed = connectors.find((c: any) => c.id === 'C9');
      const untouched = connectors.find((c: any) => c.id === '10');

      expect(changed).toEqual(
        expect.objectContaining({
          tariff_ids: ['T1'],
          last_updated: lastUpdated,
        }),
      );
      expect(untouched).not.toHaveProperty('tariff_ids');
    });

    it('falls back to String(c.id) when a connector has no ocpiId', async () => {
      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [connectorB],
        10,
        ['T1'],
        lastUpdated,
        'AVAILABLE' as any,
      );

      expect(callArg().body.connectors[0].id).toBe('10');
    });

    it('drops connectors the mapper cannot map', async () => {
      (ConnectorMapper.fromGraphql as jest.Mock)
        .mockReturnValueOnce({ id: '9' })
        .mockReturnValueOnce(undefined);

      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [connectorA, connectorB],
        9,
        ['T1'],
        lastUpdated,
        'AVAILABLE' as any,
      );

      expect(callArg().body.connectors).toHaveLength(1);
    });

    it('includes ONLY Gireve partners via partnerFilter', async () => {
      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [connectorA],
        9,
        ['T1'],
        lastUpdated,
        'AVAILABLE' as any,
      );

      const filter = callArg().partnerFilter!;
      expect(filter(GIREVE_PARTNER)).toBe(true);
      expect(filter(NORMAL_PARTNER)).toBe(false);
    });
  });

  // The two tariff broadcasts fire back-to-back from handleConnectorTariffChange.
  // Their filters must partition partners exactly — no partner may match both
  // (double-send) and no partner may match neither (silently dropped update).
  describe('Gireve / non-Gireve partition across the two tariff broadcasts', () => {
    const lastUpdated = new Date('2026-01-01T10:00:00Z');

    beforeEach(() => {
      (ConnectorMapper.fromGraphql as jest.Mock).mockReturnValue({ id: '9' });
    });

    it('routes each partner to exactly one of the two broadcasts', async () => {
      await broadcaster.broadcastPatchConnectorTariffs(
        tenant,
        'LOC1',
        'ST1',
        3,
        9,
        ['T1'],
        lastUpdated,
      );
      await broadcaster.broadcastPatchConnectorTariffsGireve(
        tenant,
        'LOC1',
        'ST1',
        3,
        [{ id: 9, evseId: 3, ocpiId: 'C9' } as any],
        9,
        ['T1'],
        lastUpdated,
        'AVAILABLE' as any,
      );

      const standardFilter = callArg(0).partnerFilter!;
      const gireveFilter = callArg(1).partnerFilter!;

      for (const partner of [GIREVE_PARTNER, NORMAL_PARTNER]) {
        const matches = [standardFilter(partner), gireveFilter(partner)].filter(
          Boolean,
        );
        expect(matches).toHaveLength(1); // exactly one, never both, never neither
      }
    });
  });

  // ===========================================================================
  // CURRENTLY UNWIRED — every caller is commented out in LocationsModule.
  // Thin coverage only: proves the method still builds a sane request, so it
  // doesn't silently rot before it's re-enabled. NOT end-to-end coverage.
  // ===========================================================================

  describe('currently unwired methods', () => {
    it('broadcastPutLocation builds a location-level PUT', async () => {
      (LocationMapper.fromGraphql as jest.Mock).mockReturnValue({
        id: 'LOC1',
        name: 'Site',
      });

      await broadcaster.broadcastPutLocation(tenant, { id: 'LOC1' } as any);

      expect(callArg()).toEqual(
        expect.objectContaining({
          httpMethod: HttpMethod.Put,
          path: '/FR/ZET/LOC1',
        }),
      );
    });

    it('broadcastPatchLocation throws when the location id is missing', async () => {
      await expect(
        broadcaster.broadcastPatchLocation(tenant, {} as any),
      ).rejects.toThrow('Own location has neither an ocpiId nor an id');
    });

    it('broadcastPatchLocation addresses the location by its ocpiId', async () => {
      await broadcaster.broadcastPatchLocation(tenant, {
        id: 42,
        ocpiId: 'FR*ZET*P000042',
      } as any);

      expect(callArg().path).toBe('/FR/ZET/FR*ZET*P000042');
    });

    it('broadcastPutEvse builds an EVSE-level PUT', async () => {
      (EvseMapper.fromGraphql as jest.Mock).mockReturnValue({ uid: 'ST1::3' });

      await broadcaster.broadcastPutEvse(
        tenant,
        { stationId: 'ST1', id: 3 } as any,
        { locationId: 'LOC1' } as any,
      );

      expect(callArg()).toEqual(
        expect.objectContaining({
          httpMethod: HttpMethod.Put,
          path: '/FR/ZET/LOC1/ST1::3',
        }),
      );
    });

    it('broadcastPutEvse throws when the mapper returns nothing', async () => {
      (EvseMapper.fromGraphql as jest.Mock).mockReturnValue(undefined);

      await expect(
        broadcaster.broadcastPutEvse(
          tenant,
          { stationId: 'ST1', id: 3 } as any,
          { locationId: 'LOC1' } as any,
        ),
      ).rejects.toThrow('Failed to map EVSE data');
    });

    it('broadcastPutConnector builds a connector-level PUT', async () => {
      (ConnectorMapper.fromGraphql as jest.Mock).mockReturnValue({ id: '9' });

      await broadcaster.broadcastPutConnector(tenant, {
        id: 9,
        stationId: 'ST1',
        evseId: 3,
        chargingStation: { locationId: 'LOC1' },
      } as any);

      expect(callArg()).toEqual(
        expect.objectContaining({
          httpMethod: HttpMethod.Put,
          path: '/FR/ZET/LOC1/ST1::3/9',
        }),
      );
    });

    it('broadcastPutConnector throws when locationId is missing', async () => {
      await expect(
        broadcaster.broadcastPutConnector(tenant, {
          id: 9,
          chargingStation: {},
        } as any),
      ).rejects.toThrow('Location ID missing in Connector data');
    });
  });
});
