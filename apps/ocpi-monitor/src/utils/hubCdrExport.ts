// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { ExcelSheet } from './excel'
import type { CurrencyAmount, HubCdrExportGroup, HubCdrExportRow } from '@/types/partner'
import { amountOf } from '@/api/partners'
import { groupByNetwork, sumCurrencyAmounts } from './network'

/** One detail sheet per network, or per operation (CC/PID). */
export type CdrSheetsBy = 'network' | 'operation'

// Export at most 4 decimals
function round4 (value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function costColumns (totalCost: CurrencyAmount[]) {
  return Object.fromEntries(totalCost.map(c => [`total_${c.currency}`, round4(c.amount)]))
}

function cdrSheetRow (network: string, cdr: HubCdrExportRow) {
  return {
    network,
    countryCode: cdr.countryCode,
    partyId: cdr.partyId,
    ocpiCdrId: cdr.ocpiCdrId,
    sessionId: cdr.sessionId ?? '',
    startDateTime: cdr.startDateTime ?? '',
    endDateTime: cdr.endDateTime ?? '',
    totalEnergyKwh: round4(cdr.totalEnergy ?? 0),
    currency: cdr.currency,
    totalCost: round4(amountOf(cdr.totalCost)),
  }
}

/**
 * Hub CDR export workbook (CPO and eMSP sides alike): a "Totals by network" sheet (one
 * row per network), a "Totals by operation" sheet (one row per CC/PID, with its
 * network), then one CDR sheet per network — every CDR of its operations,
 * sorted by start — or per operation.
 */
export function buildHubCdrExportSheets (
  groups: HubCdrExportGroup[],
  sheetsBy: CdrSheetsBy,
): ExcelSheet[] {
  const networks = groupByNetwork(groups)

  const networksRows = networks.map(n => ({
    network: n.label,
    operations: n.members.map(g => `${g.countryCode}/${g.partyId}`).join(', '),
    cdrCount: n.members.reduce((total, g) => total + g.cdrCount, 0),
    totalEnergyKwh: round4(n.members.reduce((total, g) => total + g.totalEnergyKwh, 0)),
    ...costColumns(sumCurrencyAmounts(n.members.map(g => g.totalCost))),
  }))

  const operationsRows = networks.flatMap(n =>
    n.members.map(g => ({
      network: n.label,
      countryCode: g.countryCode,
      partyId: g.partyId,
      cdrCount: g.cdrCount,
      totalEnergyKwh: round4(g.totalEnergyKwh),
      ...costColumns(g.totalCost),
    })),
  )

  const sheetPerNetwork = (): ExcelSheet[] => networks.map(n => {
    const cdrs = n.members.flatMap(g => g.cdrs)
    cdrs.sort((a, b) => (a.startDateTime ?? '').localeCompare(b.startDateTime ?? ''))
    return { name: n.label, rows: cdrs.map(cdr => cdrSheetRow(n.label, cdr)) }
  })

  const sheetPerOperation = (): ExcelSheet[] => networks.flatMap(n =>
    n.members.map(g => ({
      // CC-PID first so it survives Excel's 31-char sheet name cut
      name: n.unnamed ? `${g.countryCode}-${g.partyId}` : `${g.countryCode}-${g.partyId} ${n.label}`,
      rows: g.cdrs.map(cdr => cdrSheetRow(n.label, cdr)),
    })),
  )

  return [
    { name: 'Totals by network', rows: networksRows },
    { name: 'Totals by operation', rows: operationsRows },
    ...(sheetsBy === 'network' ? sheetPerNetwork() : sheetPerOperation()),
  ]
}
