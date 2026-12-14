// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Sender Interface GET /locations/:location_id/:evse_uid[/:connector_id],
 * against real Postgres + Hasura (GET_EVSE_BY_ID_QUERY, GET_CONNECTOR_BY_ID_QUERY).
 *
 * The ids must match what we publish:
 *  - evse_uid is UID_FORMAT(stationId, evseTypeId), so the lookup matches
 *    Evses.evseTypeId, not the DB primary key: the EVSE is seeded with
 *    id 50 / evseTypeId 1 to keep the two apart;
 *  - connector_id is Connectors.id (ConnectorMapper), not the OCPP connectorId:
 *    connectors are seeded with ids 101/111 and OCPP connectorIds 1/11.
 * An EVSE hidden from OCPI (Evses.ocpiStatus = REMOVED) is still returned, with
 * status REMOVED whatever its connectors report.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Container } from 'typedi';
import { Logger } from 'tslog';
import { startOcpiTestStack } from '../../../../Tests/helpers/setupOcpiTestStack';
import type { OcpiTestStack } from '../../../../Tests/helpers/setupOcpiTestStack';
import { OcpiGraphqlClient } from '../../graphql/OcpiGraphqlClient';
import { LocationsService } from '../LocationsService';
import { EvseActivityService } from '../EvseActivityService';
import { OcpiHeaders } from '../../model/OcpiHeaders';
import { OcpiResponseStatusCode } from '../../model/OcpiResponse';
import { EvseStatus } from '../../model/EvseStatus';

const STATION_ID = 'KEMPOWER-1';
const EVSE_DB_ID = 50;
const EVSE_TYPE_ID = 1;
const CHARGING_CONNECTOR_ID = 101; // OCPP connector 1
const REAL_CONNECTOR_ID = 111; // OCPP connector 11

describe('LocationsService.getEvseById / getConnectorById', () => {
  let stack: OcpiTestStack;
  let service: LocationsService;
  let locationId: string;
  const headers = new OcpiHeaders('FR', 'EMS', 'FR', 'CPO');

  beforeAll(async () => {
    stack = await startOcpiTestStack();
    Container.set(Logger, new Logger({ minLevel: 6 }));

    const client = new OcpiGraphqlClient(
      stack.graphqlEndpoint,
      stack.graphqlHeaders,
    );
    const logger = new Logger({ minLevel: 6 });
    service = new LocationsService(
      logger as never,
      client,
      {} as never,
      {} as never,
      new EvseActivityService(logger as never, client),
    );
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  beforeEach(async () => {
    await stack.cleanup([
      'ConnectorTariffs',
      'Tariffs',
      'Connectors',
      'Evses',
      'ChargingStations',
      'Locations',
      'Tenants',
    ]);

    const [t]: any[] = await stack.sequelize.query(
      `INSERT INTO "Tenants" (name, "isUserTenant", "countryCode", "partyId", "createdAt", "updatedAt")
       VALUES ('cpo-tenant', false, 'FR', 'CPO', now(), now()) RETURNING id`,
      { type: 'SELECT' as any },
    );
    const [loc]: any[] = await stack.sequelize.query(
      `INSERT INTO "Locations" ("tenantId", "createdAt", "updatedAt")
       VALUES (${t.id}, now(), now()) RETURNING id`,
      { type: 'SELECT' as any },
    );
    locationId = String(loc.id);

    await stack.sequelize.query(
      `INSERT INTO "ChargingStations" (id, "locationId", "tenantId", "createdAt", "updatedAt")
       VALUES ('${STATION_ID}', ${locationId}, ${t.id}, now(), now())`,
    );
    await stack.sequelize.query(
      `INSERT INTO "Evses" (id, "tenantId", "stationId", "evseTypeId", "createdAt", "updatedAt")
       VALUES (${EVSE_DB_ID}, ${t.id}, '${STATION_ID}', ${EVSE_TYPE_ID}, now(), now())`,
    );

    // one Charging connector, so the computed EVSE status is CHARGING
    const connector = (id: number, ocppConnectorId: number, status: string) =>
      stack.sequelize.query(
        `INSERT INTO "Connectors"
           (id, "stationId", "evseId", "connectorId", status, type, format, "powerType",
            "maximumVoltage", "maximumAmperage", "tenantId", "createdAt", "updatedAt")
         VALUES (${id}, '${STATION_ID}', ${EVSE_DB_ID}, ${ocppConnectorId}, '${status}',
                 'CHAdeMO', 'Cable', 'DC', 500, 125, ${t.id}, now(), now())`,
      );
    await connector(CHARGING_CONNECTOR_ID, 1, 'Charging');
    await connector(REAL_CONNECTOR_ID, 11, 'Available');

    const [tariff]: any[] = await stack.sequelize.query(
      `INSERT INTO "Tariffs" (currency, "ocpiTariffId", "tenantId", "startDateTime", "createdAt", "updatedAt")
       VALUES ('EUR', 'T1', ${t.id}, now(), now(), now()) RETURNING id`,
      { type: 'SELECT' as any },
    );
    await stack.sequelize.query(
      `INSERT INTO "ConnectorTariffs"
         ("connectorId", "connectorOcpiId", "tariffId", "tariffOcpiId", "tenantId", "createdAt", "updatedAt")
       VALUES (${REAL_CONNECTOR_ID}, '${REAL_CONNECTOR_ID}', ${tariff.id}, 'T1', ${t.id}, now(), now())`,
    );
  });

  it('finds the EVSE by the evseTypeId in its uid and returns its connectors', async () => {
    const res = await service.getEvseById(
      locationId,
      STATION_ID,
      EVSE_TYPE_ID,
      headers,
    );

    expect(res.status_code).toBe(OcpiResponseStatusCode.GenericSuccessCode);
    expect(res.data?.uid).toBe(`${STATION_ID}::${EVSE_TYPE_ID}`);
    expect(
      res.data?.connectors.map((c: { id: string }) => c.id).sort(),
    ).toEqual([String(CHARGING_CONNECTOR_ID), String(REAL_CONNECTOR_ID)]);
    expect(res.data?.status).toBe(EvseStatus.CHARGING);
  });

  it('does not match on the EVSE database id', async () => {
    const res = await service.getEvseById(
      locationId,
      STATION_ID,
      EVSE_DB_ID,
      headers,
    );

    expect(res.status_code).toBe(OcpiResponseStatusCode.ClientUnknownLocation);
  });

  it('returns an OCPI-REMOVED EVSE with status REMOVED, not the computed one', async () => {
    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'REMOVED' WHERE id = ${EVSE_DB_ID}`,
    );

    const res = await service.getEvseById(
      locationId,
      STATION_ID,
      EVSE_TYPE_ID,
      headers,
    );

    expect(res.status_code).toBe(OcpiResponseStatusCode.GenericSuccessCode);
    expect(res.data?.uid).toBe(`${STATION_ID}::${EVSE_TYPE_ID}`);
    // a connector is Charging, the published status must still be REMOVED
    expect(res.data?.status).toBe(EvseStatus.REMOVED);
  });

  describe('getConnectorById', () => {
    const get = (evseTypeId: number, connectorId: number) =>
      service.getConnectorById(
        locationId,
        STATION_ID,
        evseTypeId,
        connectorId,
        headers,
      );

    it('finds the connector by the ids we publish, with its tariff_ids', async () => {
      const res = await get(EVSE_TYPE_ID, REAL_CONNECTOR_ID);

      expect(res.status_code).toBe(OcpiResponseStatusCode.GenericSuccessCode);
      expect(res.data?.id).toBe(String(REAL_CONNECTOR_ID));
      expect(res.data?.tariff_ids).toEqual(['T1']);
    });

    it('does not match on the OCPP connectorId', async () => {
      const res = await get(EVSE_TYPE_ID, 11);

      expect(res.status_code).toBe(
        OcpiResponseStatusCode.ClientUnknownLocation,
      );
    });

    it('does not match on the EVSE database id', async () => {
      const res = await get(EVSE_DB_ID, REAL_CONNECTOR_ID);

      expect(res.status_code).toBe(
        OcpiResponseStatusCode.ClientUnknownLocation,
      );
    });

    it('answers unknown, not a generic error, for a non-numeric connector_id', async () => {
      const res = await get(EVSE_TYPE_ID, Number('abc'));

      expect(res.status_code).toBe(
        OcpiResponseStatusCode.ClientUnknownLocation,
      );
    });
  });

  // Gireve pulls (GET /locations...): OCPP 2.0.1 reports Occupied whether a
  // car charges, waits for its transaction, or stays plugged in after it
  describe('EVSE status of an OCPP 2.0.1 charge', () => {
    // StatusNotifications holds the OCPP numbers: evse 1, connector 11
    const OCPP_CONNECTOR_ID = 11;

    const setConnector = (id: number, status: string) =>
      stack.sequelize.query(
        `UPDATE "Connectors" SET status = '${status}', "evseTypeConnectorId" = ${OCPP_CONNECTOR_ID}
         WHERE id = ${id}`,
      );
    let transactionSeq = 0;
    const transaction = (isActive: boolean, endTime: string | null) =>
      stack.sequelize.query(
        `INSERT INTO "Transactions"
           ("tenantId", "stationId", "transactionId", "evseId", "isActive",
            "startTime", "endTime", "createdAt", "updatedAt")
         SELECT "tenantId", '${STATION_ID}', 'TX-${++transactionSeq}', ${EVSE_DB_ID}, ${isActive},
                '2026-12-10T13:43:11Z', ${endTime ? `'${endTime}'` : 'NULL'}, now(), now()
         FROM "Evses" WHERE id = ${EVSE_DB_ID}`,
      );
    // createdAt (our receive time) is what the plugged-in delay reads,
    // timestamp (the station's) what the end of a charge is compared with
    const statusNotification = (status: string, minutesAgo: number) =>
      stack.sequelize.query(
        `INSERT INTO "StatusNotifications"
           ("tenantId", "stationId", "evseId", "connectorId", "connectorStatus",
            timestamp, "createdAt", "updatedAt")
         SELECT "tenantId", '${STATION_ID}', ${EVSE_TYPE_ID}, ${OCPP_CONNECTOR_ID}, '${status}',
                now() - interval '${minutesAgo} minutes',
                now() - interval '${minutesAgo} minutes', now()
         FROM "Evses" WHERE id = ${EVSE_DB_ID}`,
      );
    const evseStatus = async () =>
      (await service.getEvseById(locationId, STATION_ID, EVSE_TYPE_ID, headers))
        .data?.status;

    beforeEach(async () => {
      await stack.cleanup(['StatusNotifications', 'Transactions']);
      // LocationMapper.fromGraphql (GET /locations/:id) needs coordinates
      await stack.sequelize.query(
        `UPDATE "Locations" SET coordinates = ST_GeomFromText('POINT(4.75 47.0)', 4326)
         WHERE id = ${locationId}`,
      );
      // one connector in use, the other idle
      await setConnector(CHARGING_CONNECTOR_ID, 'Available');
      await setConnector(REAL_CONNECTOR_ID, 'Occupied');
      await statusNotification('Available', 120);
    });

    it('CHARGING while the transaction runs (Occupied, no Charging status)', async () => {
      await statusNotification('Occupied', 30);
      await transaction(true, null);

      expect(await evseStatus()).toBe(EvseStatus.CHARGING);
    });

    it('BLOCKED once it ended with the cable still plugged in', async () => {
      await statusNotification('Occupied', 50);
      // the 15 min TriggerMessage keeps reporting Occupied
      await statusNotification('Occupied', 5);
      await transaction(false, '2026-12-10T14:30:00Z');

      expect(await evseStatus()).toBe(EvseStatus.BLOCKED);
      // the location itself carries the same EVSE status
      const location = await service.getLocationById(locationId, headers);
      expect(location.data?.evses?.[0]?.status).toBe(EvseStatus.BLOCKED);
    });

    it('BLOCKED at once after a short charge, cable still plugged in', async () => {
      // plugged in 1 min ago, charged, stopped 30 s ago: under 2 minutes
      await statusNotification('Occupied', 1);
      await transaction(false, new Date(Date.now() - 30_000).toISOString());

      expect(await evseStatus()).toBe(EvseStatus.BLOCKED);
    });

    it('BLOCKED when a car waits more than 2 minutes and no transaction starts', async () => {
      await statusNotification('Occupied', 3);

      expect(await evseStatus()).toBe(EvseStatus.BLOCKED);
    });

    it('AVAILABLE for a car just plugged in, transaction not started yet', async () => {
      await statusNotification('Occupied', 0.25);

      expect(await evseStatus()).toBe(EvseStatus.AVAILABLE);
    });

    it('AVAILABLE for a car just plugged in after an unplug', async () => {
      await statusNotification('Occupied', 60);
      await transaction(false, '2026-12-10T12:00:00Z');
      await statusNotification('Available', 1);
      await statusNotification('Occupied', 0.25);

      expect(await evseStatus()).toBe(EvseStatus.AVAILABLE);
    });

    it('AVAILABLE once unplugged', async () => {
      await statusNotification('Occupied', 50);
      await transaction(false, '2026-12-10T14:30:00Z');
      await setConnector(REAL_CONNECTOR_ID, 'Available');
      await statusNotification('Available', 1);

      expect(await evseStatus()).toBe(EvseStatus.AVAILABLE);
    });

    it('a transaction the station never closed does not pin an idle EVSE to CHARGING', async () => {
      await transaction(true, null);
      await setConnector(REAL_CONNECTOR_ID, 'Available');

      expect(await evseStatus()).toBe(EvseStatus.AVAILABLE);
    });
  });
});
