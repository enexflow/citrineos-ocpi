// SPDX-FileCopyrightText: 2026 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { sentSessionCost } from './sentSessionCost'

function tariff (...elements: Array<Array<{ type: string, price: unknown }>>) {
  return { currency: 'EUR', TariffElements: elements.map(priceComponents => ({ priceComponents })) }
}

describe('sentSessionCost', () => {
  it('prices the kWh at the first element\'s ENERGY price, excl. VAT, to the cent', () => {
    const t = tariff([{ type: 'TIME', price: 9 }, { type: 'ENERGY', price: 0.45 }], [{ type: 'ENERGY', price: 2 }])

    expect(sentSessionCost(17.812_24, t)).toEqual({ excl_vat: 8.02 })
  })

  it('rounds kWh to 4 decimals first, like the session it sends', () => {
    // 1.00004 kWh is sent as 1 kWh: 1000.00, not 1000.04
    expect(sentSessionCost('1.00004', tariff([{ type: 'ENERGY', price: 1000 }]))).toEqual({ excl_vat: 1000 })
  })

  it('sends 0 when the tariff has no ENERGY price or no element', () => {
    expect(sentSessionCost(12, tariff([{ type: 'FLAT', price: 1 }]))).toEqual({ excl_vat: 0 })
    expect(sentSessionCost(12, { currency: 'EUR', TariffElements: [] })).toEqual({ excl_vat: 0 })
  })

  it('treats missing kWh as 0', () => {
    expect(sentSessionCost(null, tariff([{ type: 'ENERGY', price: 0.45 }]))).toEqual({ excl_vat: 0 })
  })

  it('has nothing to show without a tariff', () => {
    expect(sentSessionCost(12, null)).toBeNull()
  })
})
