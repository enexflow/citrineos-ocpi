// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { OcpiConfigInput } from '../ocpi.types.js';
import { defineOcpiConfig } from '../defineOcpiConfig.js';

const minimalConfig: OcpiConfigInput = {
  env: 'development',
  ocpiServer: { host: '0.0.0.0', port: 8085 },
  ocpiModules: {
    credentials: { endpointPrefix: '/credentials' },
    versions: { endpointPrefix: '/versions' },
    locations: { endpointPrefix: '/locations' },
    sessions: { endpointPrefix: '/sessions' },
    cdrs: { endpointPrefix: '/cdrs' },
    tokens: { endpointPrefix: '/tokens' },
    tariffs: { endpointPrefix: '/tariffs' },
    chargingProfiles: { endpointPrefix: '/chargingprofiles' },
    commands: { endpointPrefix: '/commands' },
  },
  database: {
    host: 'localhost',
    port: 5432,
    database: 'citrine',
    username: 'citrine',
    password: 'citrine',
  },
  cache: { memory: true },
  graphql: { endpoint: 'http://localhost:8080/v1/graphql' },
  commands: {
    timeout: 30,
    ocpiBaseUrl: 'http://localhost:8085/ocpi',
    coreHeaders: {},
    ocpp1_6: {
      remoteStartTransactionRequestUrl: 'http://localhost/remoteStart',
      remoteStopTransactionRequestUrl: 'http://localhost/remoteStop',
      unlockConnectorRequestUrl: 'http://localhost/unlock',
    },
    ocpp2_0_1: {
      requestStartTransactionRequestUrl: 'http://localhost/requestStart',
      requestStopTransactionRequestUrl: 'http://localhost/requestStop',
      unlockConnectorRequestUrl: 'http://localhost/unlock',
    },
  },
  messageBroker: {
    amqp: { url: 'amqp://guest:guest@localhost:5672', exchange: 'ocpi' },
  },
  logLevel: 2,
  defaultPageLimit: 50,
  maxPageLimit: 1000,
};

describe('defineOcpiConfig', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('preserves leading zeros in gireve partyId env var', () => {
    process.env.CITRINEOS_OCPI_GIREVE_COUNTRYCODE = 'FR';
    process.env.CITRINEOS_OCPI_GIREVE_PARTYID = '007';

    const config = defineOcpiConfig(minimalConfig);

    expect(config.gireve?.countryCode).toBe('FR');
    expect(config.gireve?.partyId).toBe('007');
  });

  it('switches the cache to Redis from env vars (k8s deployment)', () => {
    process.env.CITRINEOS_OCPI_CACHE_REDIS_HOST = 'redis-ha-haproxy';
    process.env.CITRINEOS_OCPI_CACHE_REDIS_PORT = '6379';

    const config = defineOcpiConfig(structuredClone(minimalConfig));

    expect(config.cache.redis).toEqual({
      host: 'redis-ha-haproxy',
      port: 6379,
    });
  });

  it('reads event leader election settings from env vars', () => {
    process.env.CITRINEOS_OCPI_EVENTS_LEADERELECTION_ENABLED = 'false';
    process.env.CITRINEOS_OCPI_EVENTS_LEADERELECTION_RETRYINTERVALSECONDS = '5';

    const config = defineOcpiConfig(structuredClone(minimalConfig));

    expect(config.events?.leaderElection).toEqual({
      enabled: false,
      retryIntervalSeconds: 5,
    });
  });

  it('reads transaction-end catch-up settings from env vars', () => {
    process.env.CITRINEOS_OCPI_EVENTS_CATCHUP_ENABLED = 'false';
    process.env.CITRINEOS_OCPI_EVENTS_CATCHUP_INTERVALSECONDS = '300';
    process.env.CITRINEOS_OCPI_EVENTS_CATCHUP_NOTBEFORE =
      '2026-12-10T00:00:00Z';

    const config = defineOcpiConfig(structuredClone(minimalConfig));

    expect(config.events?.catchUp).toEqual({
      enabled: false,
      intervalSeconds: 300,
      notBefore: '2026-12-10T00:00:00Z',
    });
  });

  it('leaves leader election unset by default (enabled in code)', () => {
    const config = defineOcpiConfig(structuredClone(minimalConfig));

    expect(config.events?.leaderElection?.enabled).toBeUndefined();
  });
});
