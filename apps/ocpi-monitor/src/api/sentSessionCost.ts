// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

/** Tariff as the sent-sessions query returns it (priceComponents in OCPI wire format). */
export interface SentSessionTariff {
  currency: string
  TariffElements?: Array<{ priceComponents: unknown }> | null
}

function finiteNumber (value: unknown): number | null {
  if (value == null || value === '') {
    return null
  }
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * The total_cost we send partners for a session, recomputed the way the OCPI
 * server does it (BaseTransactionMapper.calculateTotalCost, fed by
 * SessionMapper): kWh rounded to 4 decimals × the ENERGY price of the tariff's
 * first element, excl. VAT, rounded to the cent; 0 when that price is missing.
 *
 * The server never stores it, and core leaves Transactions.totalCost null, so
 * the monitor has to recompute it. Null when there is no tariff: the server
 * cannot map the session at all then.
 */
export function sentSessionCost (
  totalKwh: unknown,
  tariff: SentSessionTariff | null | undefined,
): { excl_vat: number } | null {
  if (!tariff) {
    return null
  }
  const kwh = Math.round((finiteNumber(totalKwh) ?? 0) * 10_000) / 10_000
  const components = tariff.TariffElements?.[0]?.priceComponents
  const energy = Array.isArray(components)
    ? (components as Array<{ type?: unknown, price?: unknown }>).find(c => c?.type === 'ENERGY')
    : undefined
  const pricePerKwh = finiteNumber(energy?.price) ?? 0
  if (pricePerKwh <= 0) {
    return { excl_vat: 0 }
  }
  return { excl_vat: Math.round(kwh * pricePerKwh * 100) / 100 }
}
