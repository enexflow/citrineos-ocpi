// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { buildNetworkTableRows, groupByNetwork, networkKey, networkRowKey, sumCurrencyAmounts } from './network'

function op (countryCode: string, partyId: string, name: string | null) {
  return { countryCode, partyId, name }
}

describe('networkKey', () => {
  it('ignores case and surrounding spaces in the name', () => {
    expect(networkKey(op('AT', 'APC', 'Greenflux'))).toBe(networkKey(op('NL', 'GFX', ' GreenFlux ')))
  })

  it('falls back to CC/PID when the name is empty', () => {
    expect(networkKey(op('FR', 'X9Z', null))).toBe('code:FR/X9Z')
    expect(networkKey(op('FR', 'X9Z', '   '))).toBe('code:FR/X9Z')
  })

  it('never merges an unnamed operator with a network literally named like its code', () => {
    expect(networkKey(op('FR', 'X9Z', null))).not.toBe(networkKey(op('DE', 'AAA', 'FR/X9Z')))
  })
})

describe('groupByNetwork', () => {
  it('groups operators sharing a name, unnamed ones alone and last', () => {
    const groups = groupByNetwork([
      op('AT', 'APC', 'Greenflux'),
      op('FR', 'X9Z', null),
      op('AT', 'GFF', 'greenflux'),
      op('DE', 'ION', 'Ionity'),
      op('FR', 'Y1Y', null),
    ])

    expect(groups.map(g => [g.label, g.unnamed, g.members.map(m => m.partyId)])).toEqual([
      ['Greenflux', false, ['APC', 'GFF']],
      ['Ionity', false, ['ION']],
      ['FR/X9Z', true, ['X9Z']],
      ['FR/Y1Y', true, ['Y1Y']],
    ])
  })
})

describe('sumCurrencyAmounts', () => {
  it('sums per currency', () => {
    expect(sumCurrencyAmounts([
      [{ currency: 'EUR', amount: 1.5 }],
      [],
      [{ currency: 'EUR', amount: 2 }, { currency: 'CHF', amount: 3 }],
    ])).toEqual([
      { currency: 'EUR', amount: 3.5 },
      { currency: 'CHF', amount: 3 },
    ])
  })
})

describe('buildNetworkTableRows', () => {
  const eur = (amount: number) => [{ currency: 'EUR', amount }]
  const items = [
    { roamingPartnerId: 1, countryCode: 'AT', partyId: 'APC', name: 'Greenflux', tokenCount: 2, totalEnergyKwh: 10, totalCost: eur(1) },
    { roamingPartnerId: 2, countryCode: 'AT', partyId: 'GFF', name: 'Greenflux', tokenCount: 3, totalEnergyKwh: 5, totalCost: eur(2) },
    { roamingPartnerId: 3, countryCode: 'DE', partyId: 'ION', name: 'Ionity', tokenCount: 7, totalEnergyKwh: 1, totalCost: [] },
    { roamingPartnerId: 4, countryCode: 'FR', partyId: 'X9Z', name: null, tokenCount: 0, totalEnergyKwh: 0, totalCost: [] },
  ]
  const greenflux = networkRowKey({ key: networkKey(items[0]) })

  it('sums a collapsed network and leaves one-operator networks as operator rows', () => {
    const rows = buildNetworkTableRows(items, ['tokenCount'], 'network', new Set())

    expect(rows.map(r => [r.kind, r.label, r.sub, r.tokenCount, r.roamingPartnerId])).toEqual([
      ['network', 'Greenflux', 'AT/APC · AT/GFF', 5, null],
      ['operator', 'Ionity', 'DE/ION · id 3', 7, 3],
      ['operator', 'FR/X9Z', 'id 4', 0, 4],
    ])
    expect(rows[0].totalEnergyKwh).toBe(15)
    expect(rows[0].totalCost).toEqual(eur(3))
    expect(rows[2].unnamed).toBe(true)
  })

  it('lists an expanded network\'s operators under it', () => {
    const rows = buildNetworkTableRows(items, ['tokenCount'], 'network', new Set([greenflux]))

    expect(rows.slice(0, 3).map(r => [r.depth, r.label, r.sub])).toEqual([
      [0, 'Greenflux', 'AT/APC · AT/GFF'],
      [1, 'AT/APC', 'id 1'],
      [1, 'AT/GFF', 'id 2'],
    ])
  })

  it('keeps one flat row per operator in operator view', () => {
    const rows = buildNetworkTableRows(items, ['tokenCount'], 'operator', new Set([greenflux]))

    expect(rows.map(r => r.label)).toEqual(['Greenflux', 'Greenflux', 'Ionity', 'FR/X9Z'])
    expect(rows.every(r => r.kind === 'operator' && r.depth === 0)).toBe(true)
  })
})

describe('buildNetworkTableRows sorting', () => {
  const eur = (amount: number) => [{ currency: 'EUR', amount }]
  const items = [
    { roamingPartnerId: 1, countryCode: 'AT', partyId: 'APC', name: 'Greenflux', tokenCount: 1, totalEnergyKwh: 10, totalCost: eur(1) },
    { roamingPartnerId: 2, countryCode: 'AT', partyId: 'GFF', name: 'Greenflux', tokenCount: 1, totalEnergyKwh: 500, totalCost: eur(2) },
    { roamingPartnerId: 3, countryCode: 'DE', partyId: 'ION', name: 'Ionity', tokenCount: 9, totalEnergyKwh: 42, totalCost: [] },
    { roamingPartnerId: 4, countryCode: 'FR', partyId: 'X9Z', name: null, tokenCount: 0, totalEnergyKwh: 3, totalCost: [] },
  ]
  const expanded = new Set([networkRowKey({ key: networkKey(items[0]) })])
  const labels = (rows: Array<{ label: string }>) => rows.map(r => r.label)

  it('sorts networks by their totals and keeps operators under their network', () => {
    const rows = buildNetworkTableRows(items, ['tokenCount'], 'network', expanded, { key: 'totalEnergyKwh', order: 'asc' })

    expect(labels(rows)).toEqual(['FR/X9Z', 'Ionity', 'Greenflux', 'AT/APC', 'AT/GFF'])
  })

  it('sorts operators inside a network in the same direction', () => {
    const rows = buildNetworkTableRows(items, ['tokenCount'], 'network', expanded, { key: 'totalEnergyKwh', order: 'desc' })

    expect(labels(rows)).toEqual(['Greenflux', 'AT/GFF', 'AT/APC', 'Ionity', 'FR/X9Z'])
  })

  it('sorts the flat list in operator view, and keeps the order when the sort is cleared', () => {
    expect(labels(buildNetworkTableRows(items, ['tokenCount'], 'operator', expanded, { key: 'tokenCount', order: 'desc' })))
      .toEqual(['Ionity', 'Greenflux', 'Greenflux', 'FR/X9Z'])
    expect(labels(buildNetworkTableRows(items, ['tokenCount'], 'operator', expanded, { key: 'tokenCount', order: false })))
      .toEqual(['Greenflux', 'Greenflux', 'Ionity', 'FR/X9Z'])
  })
})
