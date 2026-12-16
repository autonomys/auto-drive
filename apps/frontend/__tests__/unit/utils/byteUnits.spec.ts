import {
  amountToBytes,
  bytesToAmount,
  refusedAmountReason,
} from '../../../src/utils/byteUnits'

const GB = 1024 ** 3

describe('amountToBytes', () => {
  it('counts MB, GB and TB in binary', () => {
    expect(amountToBytes('1', 'MB')).toBe(1024 ** 2)
    expect(amountToBytes('1.5', 'GB')).toBe(1.5 * GB)
    expect(amountToBytes('2', 'TB')).toBe(2 * 1024 ** 4)
    expect(amountToBytes(' 0 ', 'GB')).toBe(0)
  })

  it('refuses what is not an amount', () => {
    for (const amount of ['', ' ', 'abc', '-1', 'Infinity', '1e12']) {
      expect(amountToBytes(amount, 'TB')).toBeNull()
    }
  })

  it('says why it refuses an amount', () => {
    for (const amount of ['abc', '1,5']) {
      expect(refusedAmountReason(amount)).toBe(
        'Enter an amount in numbers, such as 1.5.',
      )
    }
    expect(refusedAmountReason('-1')).toBe('Enter 0 or more.')
    // 8,192 TB is 2^53 bytes, one past Number.MAX_SAFE_INTEGER.
    expect(amountToBytes('8191', 'TB')).not.toBeNull()
    expect(amountToBytes('8192', 'TB')).toBeNull()
    for (const amount of ['8192', 'Infinity']) {
      expect(refusedAmountReason(amount)).toBe('Enter less than 8,192 TB.')
    }
  })
})

describe('bytesToAmount', () => {
  it('picks the largest unit that reads well', () => {
    expect(bytesToAmount(50 * GB)).toEqual({ amount: '50', unit: 'GB' })
    expect(bytesToAmount(2 * 1024 * GB)).toEqual({ amount: '2', unit: 'TB' })
    expect(bytesToAmount(512 * 1024 ** 2)).toEqual({ amount: '512', unit: 'MB' })
    expect(bytesToAmount(0)).toEqual({ amount: '0', unit: 'MB' })
  })

  it('reads back a typed amount the way it was typed', () => {
    const typed = (amount: string, unit: 'MB' | 'GB' | 'TB') =>
      bytesToAmount(amountToBytes(amount, unit) as number)
    expect(typed('0.1', 'GB')).toEqual({ amount: '102.4', unit: 'MB' })
    expect(typed('1.1', 'TB')).toEqual({ amount: '1.1', unit: 'TB' })
    expect(typed('1.234', 'GB')).toEqual({ amount: '1.234', unit: 'GB' })
    // Under 1 MB, the smallest unit.
    expect(typed('0.1', 'MB')).toEqual({ amount: '0.1', unit: 'MB' })
    expect(typed('0.001', 'MB')).toEqual({ amount: '0.001', unit: 'MB' })
  })

  it('round-trips every amount exactly', () => {
    for (const bytes of [
      0,
      1,
      1000,
      104_858,
      5 * GB + 1,
      1_000_000_000,
      123 * GB,
      Number.MAX_SAFE_INTEGER,
    ]) {
      const { amount, unit } = bytesToAmount(bytes)
      expect(amountToBytes(amount, unit)).toBe(bytes)
    }
  })
})
