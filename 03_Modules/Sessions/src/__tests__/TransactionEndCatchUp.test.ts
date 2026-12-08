// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

jest.mock('@citrineos/ocpi-base', () => ({
  FIND_ENDED_ROAMING_TRANSACTIONS_QUERY:
    'FIND_ENDED_ROAMING_TRANSACTIONS_QUERY',
  FIND_CDRS_BY_TRANSACTION_IDS_QUERY: 'FIND_CDRS_BY_TRANSACTION_IDS_QUERY',
}));

import { Logger } from 'tslog';
import type { CatchUpSettings } from '../TransactionEndCatchUp.js';
import {
  catchUpSettingsFromConfig,
  TransactionEndCatchUp,
} from '../TransactionEndCatchUp.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const MIN = 60_000;

const settings: CatchUpSettings = {
  intervalMs: 10 * MIN,
  lookbackMs: 24 * 60 * MIN,
  minAgeMs: 5 * MIN,
  batchSize: 200,
};

interface Ended {
  id: number;
  endTime: string;
  partnerId: number;
}

function ended(id: number, partnerId = 42, minutesAgo = 30): Ended {
  return {
    id,
    partnerId,
    endTime: new Date(NOW.getTime() - minutesAgo * MIN).toISOString(),
  };
}

describe('TransactionEndCatchUp', () => {
  let request: jest.Mock;
  let finish: jest.Mock;
  let endedRows: Ended[];
  let cdrRows: Array<{ transactionId: number; toTenantPartnerId: number }>;

  function make(overrides: Partial<CatchUpSettings> = {}) {
    return new TransactionEndCatchUp(
      { request } as never,
      new Logger({ type: 'hidden' }),
      { ...settings, ...overrides },
      finish,
      () => NOW,
    );
  }

  beforeEach(() => {
    endedRows = [];
    cdrRows = [];
    finish = jest.fn().mockResolvedValue(undefined);
    request = jest.fn(
      async (
        query: string,
        variables: {
          limit?: number;
          offset?: number;
          transactionIds?: number[];
        },
      ) => {
        if (query === 'FIND_ENDED_ROAMING_TRANSACTIONS_QUERY') {
          const { limit = 0, offset = 0 } = variables;
          return {
            Transactions: endedRows.slice(offset, offset + limit).map((t) => ({
              id: t.id,
              endTime: t.endTime,
              authorization: { tenantPartnerId: t.partnerId },
            })),
          };
        }
        return {
          Cdrs: cdrRows.filter((c) =>
            variables.transactionIds?.includes(c.transactionId),
          ),
        };
      },
    );
  });

  it('finishes only the ended transactions that have no CDR row for their token owner', async () => {
    endedRows = [ended(1), ended(2), ended(3, 7)];
    // 2 has its CDR; 3 has a CDR, but for another partner than its token owner.
    cdrRows = [
      { transactionId: 2, toTenantPartnerId: 42 },
      { transactionId: 3, toTenantPartnerId: 99 },
    ];

    const result = await make().runOnce();

    expect(finish.mock.calls).toEqual([[1], [3]]);
    expect(result).toEqual({ checked: 3, missing: 2, finished: 2, failed: 0 });
  });

  it('queries ends between lookback and minAge ago, and the CDRs of those transactions only', async () => {
    endedRows = [ended(1), ended(2)];

    await make().runOnce();

    expect(request).toHaveBeenNthCalledWith(
      1,
      'FIND_ENDED_ROAMING_TRANSACTIONS_QUERY',
      {
        from: '2026-12-06T12:00:00.000Z',
        to: '2026-12-07T11:55:00.000Z',
        limit: 200,
        offset: 0,
      },
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      'FIND_CDRS_BY_TRANSACTION_IDS_QUERY',
      { transactionIds: [1, 2] },
    );
  });

  it('pages through the whole window, so a missing CDR is not hidden behind delivered ones', async () => {
    endedRows = [ended(1), ended(2), ended(3), ended(4), ended(5)];
    cdrRows = [1, 2, 3, 4].map((id) => ({
      transactionId: id,
      toTenantPartnerId: 42,
    }));

    const result = await make({ batchSize: 2 }).runOnce();

    expect(finish.mock.calls).toEqual([[5]]);
    expect(result).toEqual({ checked: 5, missing: 1, finished: 1, failed: 0 });
    const offsets = request.mock.calls
      .filter(([q]) => q === 'FIND_ENDED_ROAMING_TRANSACTIONS_QUERY')
      .map(([, v]) => v.offset);
    expect(offsets).toEqual([0, 2, 4]);
  });

  it('stops paging after a full last page comes back empty', async () => {
    endedRows = [ended(1), ended(2)];
    cdrRows = [];

    await make({ batchSize: 2 }).runOnce();

    const offsets = request.mock.calls
      .filter(([q]) => q === 'FIND_ENDED_ROAMING_TRANSACTIONS_QUERY')
      .map(([, v]) => v.offset);
    expect(offsets).toEqual([0, 2]);
  });

  it('never looks before notBefore', async () => {
    await make({ notBefore: new Date('2026-12-07T08:00:00.000Z') }).runOnce();

    expect(request).toHaveBeenCalledWith(
      'FIND_ENDED_ROAMING_TRANSACTIONS_QUERY',
      expect.objectContaining({ from: '2026-12-07T08:00:00.000Z' }),
    );
  });

  it('does not query at all when notBefore is later than the window end', async () => {
    const result = await make({
      notBefore: new Date('2026-12-07T11:58:00.000Z'),
    }).runOnce();

    expect(request).not.toHaveBeenCalled();
    expect(result.checked).toBe(0);
  });

  it('does not query the CDRs when no transaction ended in the window', async () => {
    await make().runOnce();

    expect(request).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
  });

  it('tries a transaction once: one without a tariff never gets a CDR, and its session must not be resent every run', async () => {
    endedRows = [ended(1)];
    const job = make();

    await job.runOnce();
    const second = await job.runOnce();

    expect(finish).toHaveBeenCalledTimes(1);
    expect(second.missing).toBe(0);
  });

  it('retries next run a transaction whose attempt threw, and carries on with the others', async () => {
    endedRows = [ended(1), ended(2)];
    finish.mockRejectedValueOnce(new Error('Hasura down'));
    const job = make();

    const first = await job.runOnce();
    expect(first).toEqual({ checked: 2, missing: 2, finished: 1, failed: 1 });
    expect(finish.mock.calls).toEqual([[1], [2]]);

    finish.mockClear();
    await job.runOnce();
    expect(finish.mock.calls).toEqual([[1]]);
  });

  describe('timer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    async function flush() {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }

    it('runs right away on start, then every interval until stopped', async () => {
      const job = make();

      job.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(10 * MIN - 1);
      expect(request).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);

      await job.stop();
      await jest.advanceTimersByTimeAsync(60 * MIN);
      expect(request).toHaveBeenCalledTimes(2);
    });

    it('stops a run in progress before its next transaction', async () => {
      endedRows = [ended(1), ended(2)];
      let release!: () => void;
      finish.mockImplementationOnce(
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      const job = make();

      job.start();
      await jest.advanceTimersByTimeAsync(0);
      await flush();
      expect(finish).toHaveBeenCalledTimes(1);

      const stopped = job.stop();
      release();
      await stopped;

      expect(finish).toHaveBeenCalledTimes(1);
    });

    it('starts only once when start is called twice', async () => {
      const job = make();

      job.start();
      job.start();
      await jest.advanceTimersByTimeAsync(0);

      expect(request).toHaveBeenCalledTimes(1);
      await job.stop();
    });
  });
});

describe('catchUpSettingsFromConfig', () => {
  it('defaults to every 10 min, ends between 24 h and 5 min ago', () => {
    expect(catchUpSettingsFromConfig(undefined)).toEqual({
      intervalMs: 600_000,
      lookbackMs: 86_400_000,
      minAgeMs: 300_000,
      notBefore: undefined,
      batchSize: 200,
    });
  });

  it('reads seconds and the notBefore date', () => {
    expect(
      catchUpSettingsFromConfig({
        intervalSeconds: 60,
        lookbackSeconds: 3600,
        minAgeSeconds: 120,
        notBefore: '2026-12-10T00:00:00Z',
        batchSize: 10,
      }),
    ).toEqual({
      intervalMs: 60_000,
      lookbackMs: 3_600_000,
      minAgeMs: 120_000,
      notBefore: new Date('2026-12-10T00:00:00Z'),
      batchSize: 10,
    });
  });
});
