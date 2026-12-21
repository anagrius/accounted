import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { accrualRemaining } from '../remaining'
import { computeInstallmentAmounts } from '../compute'

describe('accrualRemaining', () => {
  it('is the total minus the posted months, whatever is pending', () => {
    // A twelve-month schedule with its first month posted at approval.
    const installments = [
      { status: 'posted', amount: 4998.27 },
      ...Array.from({ length: 10 }, () => ({ status: 'pending', amount: 4998.26 })),
      { status: 'pending', amount: 4998.31 },
    ]
    expect(accrualRemaining(59979.18, installments)).toBe(54980.91)
  })

  it('is the whole total before any month is posted', () => {
    expect(accrualRemaining(1200, [{ status: 'pending', amount: 600 }, { status: 'pending', amount: 600 }])).toBe(1200)
  })

  it('is zero once every month is posted', () => {
    expect(accrualRemaining(100.01, [{ status: 'posted', amount: 50 }, { status: 'posted', amount: 50.01 }])).toBe(0)
  })

  it('leaves cancelled months out, like pending ones', () => {
    expect(accrualRemaining(300, [{ status: 'posted', amount: 100 }, { status: 'cancelled', amount: 200 }])).toBe(200)
  })

  it('is exact to the öre on a total near the column ceiling', () => {
    // 36 months of 9 000 000 000 000,32 kr with 35 posted: a float sum of
    // the posted months is an öre off, and the re-plan would not balance.
    const amounts = computeInstallmentAmounts(9000000000000.32, 36)
    const installments = amounts.map((amount, i) => ({ status: i < 35 ? 'posted' : 'pending', amount }))
    expect(accrualRemaining(9000000000000.32, installments)).toBe(250000000000)
  })

  it('reads amounts that arrive as text', () => {
    const fromDb = [{ status: 'posted', amount: '0.10' as unknown as number }]
    expect(accrualRemaining('0.30' as unknown as number, fromDb)).toBe(0.2)
  })
})

describe('"Ändra periodisering" dialog', () => {
  it('shows what is left before the dry run has answered, not 0 kr', () => {
    const src = readFileSync(
      path.join(process.cwd(), 'src/components/bookkeeping/AccrualReplanDialog.tsx'),
      'utf8',
    )
    expect(src).not.toContain('preview?.remaining_amount ?? 0')
    expect(src).toContain('accrualRemaining(schedule.total_amount, schedule.installments)')
  })
})
