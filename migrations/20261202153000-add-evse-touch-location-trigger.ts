// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

'use strict';

import type { QueryInterface } from 'sequelize';

export default {
  up: async (queryInterface: QueryInterface) => {
    await queryInterface.sequelize.query(`
      CREATE OR REPLACE FUNCTION "EvseTouchLocation"()
      RETURNS trigger AS $$
      DECLARE
        ownLocationId integer;
      BEGIN
        -- only our own locations: partner EVSEs carry live status in ocpiStatus and must not touch anything
        SELECT l."id" INTO ownLocationId
        FROM "ChargingStations" cs
        JOIN "Locations" l ON l."id" = cs."locationId" AND l."tenantId" = NEW."tenantId"
        WHERE cs."id" = NEW."stationId"
          AND cs."tenantId" = NEW."tenantId"
          AND l."ownerTenantPartnerId" IS NULL
          AND l."roamingPartnerId" IS NULL;

        IF ownLocationId IS NULL THEN
          RETURN NEW;
        END IF;

        -- now() is fixed per transaction, so a bulk update writes the Location once
        -- touch updatedAt only: LocationNotify returns before pg_notify when nothing else changed
        UPDATE "Locations" SET "updatedAt" = now()
        WHERE "id" = ownLocationId AND "updatedAt" IS DISTINCT FROM now();

        IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
          NEW."updatedAt" := now();
        END IF;

        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);

    await queryInterface.sequelize.query(
      `DROP TRIGGER IF EXISTS "EvseTouchLocation" ON "Evses";`,
    );

    // sizopt unpublishes via Hasura (ocpiStatus only), which bypasses Sequelize and leaves updatedAt stale
    await queryInterface.sequelize.query(`
      CREATE TRIGGER "EvseTouchLocation"
      BEFORE UPDATE OF "ocpiStatus", "removed" ON "Evses"
      FOR EACH ROW
      WHEN (OLD."ocpiStatus" IS DISTINCT FROM NEW."ocpiStatus" OR OLD."removed" IS DISTINCT FROM NEW."removed")
      EXECUTE FUNCTION "EvseTouchLocation"();
    `);
  },

  down: async (queryInterface: QueryInterface) => {
    await queryInterface.sequelize.query(
      `DROP TRIGGER IF EXISTS "EvseTouchLocation" ON "Evses";`,
    );
    await queryInterface.sequelize.query(
      `DROP FUNCTION IF EXISTS "EvseTouchLocation"();`,
    );
  },
};
