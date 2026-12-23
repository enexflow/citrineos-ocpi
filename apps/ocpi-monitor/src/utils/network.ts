// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type { CurrencyAmount } from '@/types/partner'

/**
 * A hub "network" (e.g. Greenflux) spans several operations, each one
 * country_code + party_id (AT/APC, AT/GFF, ...). We have no network entity:
 * operations of the same network are registered under the same
 * RoamingPartners.name, so that name is the grouping key.
 */
export interface NetworkMember {
  name: string | null
  countryCode: string
  partyId: string
}

export interface NetworkGroup<T extends NetworkMember> {
  /** Stable key: normalised name, or CC/PID for an unnamed operation */
  key: string
  /** Display label: the name as typed, or CC/PID for an unnamed operation */
  label: string
  /** True when the operation has no name and stands alone */
  unnamed: boolean
  members: T[]
}

function operationCode (member: NetworkMember): string {
  return `${member.countryCode}/${member.partyId}`
}

/** Trim + case-insensitive, so "GreenFlux " and "Greenflux" group together. */
export function networkKey (member: NetworkMember): string {
  const name = member.name?.trim()
  return name ? `name:${name.toLowerCase()}` : `code:${operationCode(member)}`
}

/**
 * Group operations by network. Members keep their input order; the label is
 * the first member's name; named networks come first, sorted by label, then
 * unnamed operations.
 */
export function groupByNetwork<T extends NetworkMember> (members: T[]): NetworkGroup<T>[] {
  const groups = new Map<string, NetworkGroup<T>>()
  for (const member of members) {
    const key = networkKey(member)
    let group = groups.get(key)
    if (!group) {
      const name = member.name?.trim()
      group = {
        key,
        label: name || operationCode(member),
        unnamed: !name,
        members: [],
      }
      groups.set(key, group)
    }
    group.members.push(member)
  }
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted needs ES2023 lib, not configured here
  return [...groups.values()].sort((a, b) =>
    Number(a.unnamed) - Number(b.unnamed)
    || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
  )
}

/** Sum per-currency amounts across several lists, keeping first-seen currency order. */
export function sumCurrencyAmounts (lists: CurrencyAmount[][]): CurrencyAmount[] {
  const totals = new Map<string, number>()
  for (const list of lists) {
    for (const { currency, amount } of list) {
      totals.set(currency, (totals.get(currency) ?? 0) + amount)
    }
  }
  return [...totals.entries()].map(([currency, amount]) => ({ currency, amount }))
}

/** What a hub partner summary row (CPO or eMSP side) carries for the table. */
export interface HubPartnerSummary extends NetworkMember {
  roamingPartnerId: number
  totalEnergyKwh: number
  totalCost: CurrencyAmount[]
}

export type NetworkView = 'network' | 'operation'

/**
 * One hub table line: a whole network (several operations, collapsible) or a
 * single operation — alone at the top level, or nested under its network.
 */
export interface NetworkRowMeta {
  key: string
  kind: 'network' | 'operation'
  depth: 0 | 1
  label: string
  sub: string
  unnamed: boolean
  memberCount: number
  /** null on a network row: it has no single partner to open */
  roamingPartnerId: number | null
  totalEnergyKwh: number
  totalCost: CurrencyAmount[]
}

/** A table line plus the page's own count columns (tokens, tariffs, ...), summed on network rows. */
export type NetworkTableRow<K extends string> = NetworkRowMeta & Record<K, number>

function rowCounts<K extends string> (
  members: Array<Record<K, number>>,
  countKeys: readonly K[],
): Record<K, number> {
  return Object.fromEntries(
    countKeys.map(key => [key, members.reduce((total, m) => total + m[key], 0)]),
  ) as Record<K, number>
}

function operationTableRow<K extends string, T extends HubPartnerSummary & Record<K, number>> (
  item: T,
  countKeys: readonly K[],
  depth: 0 | 1,
): NetworkTableRow<K> {
  const name = item.name?.trim()
  const code = operationCode(item)
  const id = `id ${item.roamingPartnerId}`
  const meta: NetworkRowMeta = {
    key: `rp:${item.roamingPartnerId}`,
    kind: 'operation',
    depth,
    // Nested under its network, the name is already on the parent row
    label: depth === 1 ? code : (name || code),
    sub: depth === 0 && name ? `${code} · ${id}` : id,
    unnamed: !name,
    memberCount: 1,
    roamingPartnerId: item.roamingPartnerId,
    totalEnergyKwh: item.totalEnergyKwh,
    totalCost: item.totalCost,
  }
  return { ...meta, ...rowCounts([item], countKeys) }
}

/** Row key of a network row, as tracked in the expanded set. */
export function networkRowKey (group: { key: string }): string {
  return `net:${group.key}`
}

/** A column sort, as v-data-table's sort-by gives it. */
export interface NetworkTableSort {
  key: string
  order?: 'asc' | 'desc' | boolean
}

/** Stable sort of rows by a numeric column; ties and unsorted keep their order. */
function sortRows<R> (rows: R[], sort: NetworkTableSort | undefined): R[] {
  if (!sort || (sort.order !== 'asc' && sort.order !== 'desc')) {
    return rows
  }
  const direction = sort.order === 'desc' ? -1 : 1
  const value = (row: R) => {
    const v = (row as Record<string, unknown>)[sort.key]
    return typeof v === 'number' ? v : Number.NEGATIVE_INFINITY
  }
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted needs ES2023 lib, not configured here
  return rows.slice().sort((a, b) => direction * (value(a) - value(b)))
}

/**
 * Flatten hub partner summaries into table rows. 'operation' view: one row per
 * operation. 'network' view: one row per network with its counts, energy and
 * cost summed, followed by its operations when its row key is in `expanded`; a
 * network of one operation is just that operation's row. With `sort`, operation
 * rows are sorted in 'operation' view; in 'network' view the top-level rows
 * are sorted by their (summed) value and each network's operations among
 * themselves, so they stay under their network.
 */
export function buildNetworkTableRows<K extends string, T extends HubPartnerSummary & Record<K, number>> (
  items: T[],
  countKeys: readonly K[],
  view: NetworkView,
  expanded: ReadonlySet<string>,
  sort?: NetworkTableSort,
): NetworkTableRow<K>[] {
  if (view === 'operation') {
    return sortRows(items.map(item => operationTableRow(item, countKeys, 0)), sort)
  }
  const blocks: Array<{ head: NetworkTableRow<K>, children: NetworkTableRow<K>[] }> = []
  for (const group of groupByNetwork(items)) {
    if (group.members.length === 1) {
      blocks.push({ head: operationTableRow(group.members[0], countKeys, 0), children: [] })
      continue
    }
    const key = networkRowKey(group)
    const meta: NetworkRowMeta = {
      key,
      kind: 'network',
      depth: 0,
      label: group.label,
      sub: group.members.map(m => operationCode(m)).join(' · '),
      unnamed: false,
      memberCount: group.members.length,
      roamingPartnerId: null,
      totalEnergyKwh: group.members.reduce((total, m) => total + m.totalEnergyKwh, 0),
      totalCost: sumCurrencyAmounts(group.members.map(m => m.totalCost)),
    }
    blocks.push({
      head: { ...meta, ...rowCounts(group.members, countKeys) },
      children: expanded.has(key)
        ? sortRows(group.members.map(m => operationTableRow(m, countKeys, 1)), sort)
        : [],
    })
  }
  const heads = sortRows(blocks.map(b => b.head), sort)
  const childrenOf = new Map(blocks.map(b => [b.head.key, b.children]))
  return heads.flatMap(head => [head, ...(childrenOf.get(head.key) ?? [])])
}
