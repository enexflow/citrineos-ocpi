// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/**
 * EvseTouchLocation: an Evses.ocpiStatus/removed change on one of OUR locations bumps
 * Locations.updatedAt (and Evses.updatedAt) so incremental OCPI pulls see it, without
 * triggering a LocationNotification push.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import pg from 'pg';
import { QueryTypes } from 'sequelize';
import { startOcpiTestStack } from '../../../../Tests/helpers/setupOcpiTestStack';
import type { OcpiTestStack } from '../../../../Tests/helpers/setupOcpiTestStack';

const PAST = '2020-01-01T00:00:00Z';

describe('EvseTouchLocation trigger', () => {
  let stack: OcpiTestStack;
  let listener: pg.Client;
  let channels: string[];
  let tenantId: number;
  let locationId: number;
  let stationId: string;

  beforeAll(async () => {
    stack = await startOcpiTestStack();
    listener = new pg.Client({ connectionString: stack.pgConnectionString });
    await listener.connect();
    await listener.query('LISTEN "LocationNotification"');
    await listener.query('LISTEN "EvseNotification"');
    listener.on('notification', (msg) => channels.push(msg.channel));
  });

  afterAll(async () => {
    await listener?.end();
    await stack?.stop();
  });

  async function one<T extends object>(sql: string): Promise<T> {
    const [row] = await stack.sequelize.query<T>(sql, {
      type: QueryTypes.SELECT,
    });
    return row;
  }

  // NOTIFY is delivered asynchronously to the listener, so only notification assertions need this wait.
  async function settle(): Promise<void> {
    await new Promise((r) => setTimeout(r, 300));
    channels = [];
  }

  async function seedLocation(partnerId: number | null): Promise<number> {
    const row = await one<{ id: number }>(
      `INSERT INTO "Locations" ("tenantId", "ownerTenantPartnerId", "createdAt", "updatedAt")
       VALUES (${tenantId}, ${partnerId ?? 'NULL'}, '${PAST}', '${PAST}') RETURNING id`,
    );
    return row.id;
  }

  async function seedStation(id: string, locId: number | null): Promise<void> {
    await stack.sequelize.query(
      `INSERT INTO "ChargingStations" (id, "locationId", "tenantId", "createdAt", "updatedAt")
       VALUES ('${id}', ${locId ?? 'NULL'}, ${tenantId}, now(), now())`,
    );
  }

  // Core enforces unique (stationId, evseTypeId), so each seeded Evse needs its own type.
  let nextEvseTypeId = 3;

  async function seedEvse(
    station: string,
    opts: { ocpiStatus?: string; removed?: boolean } = {},
  ): Promise<number> {
    const row = await one<{ id: number }>(
      `INSERT INTO "Evses" ("tenantId", "stationId", "evseTypeId", "ocpiStatus", removed, "createdAt", "updatedAt")
       VALUES (${tenantId}, '${station}', ${nextEvseTypeId++}, ${opts.ocpiStatus ? `'${opts.ocpiStatus}'` : 'NULL'}, ${opts.removed ?? false}, '${PAST}', '${PAST}')
       RETURNING id`,
    );
    return row.id;
  }

  async function seedPartnerEvse(): Promise<{
    locId: number;
    evseId: number;
  }> {
    const partner = await one<{ id: number }>(
      `INSERT INTO "TenantPartners" ("tenantId", "countryCode", "partyId", "partnerProfileOCPI", "createdAt", "updatedAt")
       VALUES (${tenantId}, 'FR', 'EMS', '{}'::jsonb, now(), now()) RETURNING id`,
    );
    const locId = await seedLocation(partner.id);
    const partnerStation = `PST-${Date.now()}`;
    await seedStation(partnerStation, locId);
    const evseId = await seedEvse(partnerStation, { ocpiStatus: 'AVAILABLE' });
    return { locId, evseId };
  }

  async function epochMs(sql: string): Promise<number> {
    const row = await one<{ updatedAt: Date }>(sql);
    return new Date(row.updatedAt).getTime();
  }

  const locUpdatedAt = (id = locationId): Promise<number> =>
    epochMs(`SELECT "updatedAt" FROM "Locations" WHERE id = ${id}`);

  const evseUpdatedAt = (id: number): Promise<number> =>
    epochMs(`SELECT "updatedAt" FROM "Evses" WHERE id = ${id}`);

  async function resetDates(evseIds: number[]) {
    await stack.sequelize.query(
      `UPDATE "Locations" SET "updatedAt" = '${PAST}'`,
    );
    await stack.sequelize.query(
      `UPDATE "Evses" SET "updatedAt" = '${PAST}' WHERE id IN (${evseIds.join(',')})`,
    );
  }

  const past = new Date(PAST).getTime();

  beforeEach(async () => {
    await stack.cleanup([
      'Evses',
      'ChargingStations',
      'Locations',
      'TenantPartners',
      'Tenants',
    ]);
    stationId = `ST-${Date.now()}`;
    const t = await one<{ id: number }>(
      `INSERT INTO "Tenants" (name, "isUserTenant", "countryCode", "partyId", "createdAt", "updatedAt")
       VALUES ('cpo-tenant', false, 'FR', 'CPO', now(), now()) RETURNING id`,
    );
    tenantId = t.id;
    locationId = await seedLocation(null);
    await seedStation(stationId, locationId);
    await settle();
  });

  it('ocpiStatus null -> REMOVED bumps Location and Evse updatedAt without a LocationNotification', async () => {
    const evseId = await seedEvse(stationId);
    await settle();

    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'REMOVED' WHERE id = ${evseId}`,
    );
    await settle();

    expect(await locUpdatedAt()).toBeGreaterThan(past);
    expect(await evseUpdatedAt(evseId)).toBeGreaterThan(past);
    expect(channels).toContain('EvseNotification');
    expect(channels).not.toContain('LocationNotification');
  });

  it('ocpiStatus REMOVED -> null bumps both again', async () => {
    const evseId = await seedEvse(stationId, { ocpiStatus: 'REMOVED' });
    await resetDates([evseId]);

    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = NULL WHERE id = ${evseId}`,
    );

    expect(await locUpdatedAt()).toBeGreaterThan(past);
    expect(await evseUpdatedAt(evseId)).toBeGreaterThan(past);
  });

  it('removed false -> true bumps Location updatedAt', async () => {
    const evseId = await seedEvse(stationId, { removed: false });
    await resetDates([evseId]);

    await stack.sequelize.query(
      `UPDATE "Evses" SET removed = true WHERE id = ${evseId}`,
    );

    expect(await locUpdatedAt()).toBeGreaterThan(past);
  });

  it('an unrelated column change or a same-value ocpiStatus leaves Location untouched', async () => {
    const evseId = await seedEvse(stationId, { ocpiStatus: 'REMOVED' });
    await resetDates([evseId]);

    await stack.sequelize.query(
      `UPDATE "Evses" SET "physicalReference" = 'PR-1' WHERE id = ${evseId}`,
    );
    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'REMOVED' WHERE id = ${evseId}`,
    );

    expect(await locUpdatedAt()).toBe(past);
  });

  it('partner location: status change touches neither Location nor Evse updatedAt', async () => {
    const { locId, evseId } = await seedPartnerEvse();

    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'CHARGING' WHERE id = ${evseId}`,
    );

    expect(await locUpdatedAt(locId)).toBe(past);
    expect(await evseUpdatedAt(evseId)).toBe(past);
  });

  it('a bulk update of several Evses of one own location bumps the Location', async () => {
    const e1 = await seedEvse(stationId);
    const e2 = await seedEvse(stationId);
    await resetDates([e1, e2]);

    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'REMOVED' WHERE id IN (${e1}, ${e2})`,
    );

    expect(await locUpdatedAt()).toBeGreaterThan(past);
    expect(await evseUpdatedAt(e1)).toBeGreaterThan(past);
    expect(await evseUpdatedAt(e2)).toBeGreaterThan(past);
  });

  it('keeps a caller-supplied Evses.updatedAt', async () => {
    const evseId = await seedEvse(stationId);
    const supplied = '2021-06-15T12:00:00Z';

    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'REMOVED', "updatedAt" = '${supplied}' WHERE id = ${evseId}`,
    );

    expect(await evseUpdatedAt(evseId)).toBe(new Date(supplied).getTime());
    expect(await locUpdatedAt()).toBeGreaterThan(past);
  });

  it('an Evse on a station with no location updates without touching any Location', async () => {
    // ChargingStations.locationId is nullable in core, so this cannot hit an FK violation.
    const orphanStation = `ORPHAN-${Date.now()}`;
    await seedStation(orphanStation, null);
    const evseId = await seedEvse(orphanStation);
    await resetDates([evseId]);

    await stack.sequelize.query(
      `UPDATE "Evses" SET "ocpiStatus" = 'REMOVED' WHERE id = ${evseId}`,
    );

    expect(await locUpdatedAt()).toBe(past);
    expect(await evseUpdatedAt(evseId)).toBe(past);
  });
});
