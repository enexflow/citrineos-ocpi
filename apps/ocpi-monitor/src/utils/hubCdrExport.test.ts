// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { HubCdrExportGroup, HubCdrExportRow } from '@/types/partner'
import { describe, expect, it, vi } from 'vitest'
import { buildHubCdrExportSheets } from './hubCdrExport'

// api/partners (amountOf) pulls in the GraphQL client, which reads window config on import
vi.mock('@/config', () => ({ readEnv: () => undefined }))

function cdr (partyId: string, ocpiCdrId: string, startDateTime: string): HubCdrExportRow {
  return {
    name: null,
    countryCode: 'AT',
    partyId,
    ocpiCdrId,
    sessionId: null,
    startDateTime,
    endDateTime: null,
    totalEnergy: 1.234_56,
    totalCost: { excl_vat: 2, incl_vat: 2.4 },
    currency: 'EUR',
  }
}

function group (partyId: string, name: string | null, cdrs: HubCdrExportRow[]): HubCdrExportGroup {
  return {
    name,
    countryCode: 'AT',
    partyId,
    cdrCount: cdrs.length,
    totalEnergyKwh: cdrs.length * 1.234_56,
    totalCost: [{ currency: 'EUR', amount: cdrs.length * 2 }],
    cdrs,
  }
}

const groups = [
  group('APC', 'Greenflux', [cdr('APC', 'A1', '2026-12-01T10:00:00.000Z'), cdr('APC', 'A2', '2026-12-03T10:00:00.000Z')]),
  group('GFF', 'greenflux ', [cdr('GFF', 'G1', '2026-12-02T10:00:00.000Z')]),
  group('X9Z', null, [cdr('X9Z', 'X1', '2026-12-01T00:00:00.000Z')]),
]

describe('buildHubCdrExportSheets', () => {
  const sheets = buildHubCdrExportSheets(groups)

  it('starts with the totals by operation, then by network', () => {
    const [operations, networks] = sheets

    expect(operations.name).toBe('Totals by operation')
    expect(operations.rows.map(r => [r.network, r.partyId])).toEqual([
      ['Greenflux', 'APC'],
      ['Greenflux', 'GFF'],
      ['AT/X9Z', 'X9Z'],
    ])
    expect(networks.name).toBe('Totals by network')
    expect(networks.rows).toEqual([
      { network: 'Greenflux', operations: 'AT/APC, AT/GFF', cdrCount: 3, totalEnergyKwh: 3.7037, total_EUR: 6 },
      { network: 'AT/X9Z', operations: 'AT/X9Z', cdrCount: 1, totalEnergyKwh: 1.2346, total_EUR: 2 },
    ])
  })

  it('then gives each network its merged sheet followed by its operations\' sheets', () => {
    expect(sheets.map(s => s.name)).toEqual([
      'Totals by operation',
      'Totals by network',
      'Greenflux',
      'AT-APC Greenflux',
      'AT-GFF Greenflux',
      'AT-X9Z',
    ])
    expect(sheets[2].rows.map(r => r.ocpiCdrId)).toEqual(['A1', 'G1', 'A2'])
    expect(sheets[2].rows[0]).toMatchObject({ network: 'Greenflux', partyId: 'APC', totalCost: 2.4 })
    expect(sheets[3].rows.map(r => r.ocpiCdrId)).toEqual(['A1', 'A2'])
  })

  it('skips the network sheet of a one-operation network, which would repeat the operation\'s', () => {
    expect(sheets.filter(s => s.name.includes('X9Z')).map(s => s.name)).toEqual(['AT-X9Z'])
  })
})
