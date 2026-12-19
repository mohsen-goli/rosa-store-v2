import { describe, expect, it } from 'vitest'
import { discounted, formatPrice, localizeDigits } from './utils'

describe('localizeDigits', () => {
  it('returns Latin digits for English', () => {
    expect(localizeDigits('Order 42', 'en')).toBe('Order 42')
  })

  it('converts digits to Persian for Farsi', () => {
    expect(localizeDigits('123', 'fa')).toBe('۱۲۳')
  })

  it('converts digits to Arabic for Arabic', () => {
    expect(localizeDigits('123', 'ar')).toBe('١٢٣')
  })

  it('accepts numbers as input', () => {
    expect(localizeDigits(7, 'fa')).toBe('۷')
  })
})

describe('formatPrice', () => {
  it('groups thousands with commas in English', () => {
    expect(formatPrice(1250000, 'en')).toBe('1,250,000')
  })

  it('groups thousands and localizes digits in Farsi', () => {
    expect(formatPrice(1250000, 'fa')).toBe('۱,۲۵۰,۰۰۰')
  })

  it('formats zero', () => {
    expect(formatPrice(0, 'en')).toBe('0')
  })
})

describe('discounted', () => {
  it('returns the original price when no discount is given', () => {
    expect(discounted(50000)).toBe(50000)
    expect(discounted(50000, undefined)).toBe(50000)
  })

  it('applies a percentage discount', () => {
    expect(discounted(100000, 20)).toBe(80000)
  })

  it('rounds fractional results', () => {
    expect(discounted(999, 15)).toBe(849)
  })

  it('treats a zero discount as no discount', () => {
    expect(discounted(1000, 0)).toBe(1000)
  })
})
