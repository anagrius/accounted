import { roundOre, sumOre } from '@/lib/money'

/**
 * What is left of a periodisering: the schedule's total minus the months
 * already posted. The months not yet posted share it when the schedule is
 * re-planned (replanRemainingInstallments), and it is what "Ändra
 * periodisering" and the periodiseringar page show as left. Client-safe;
 * amounts are read with Number() since a numeric column can arrive as text.
 */
export function accrualRemaining(
  totalAmount: number,
  installments: readonly { status: string; amount: number }[],
): number {
  const posted = installments.filter((i) => i.status === 'posted').map((i) => Number(i.amount))
  return roundOre(Number(totalAmount) - sumOre(posted))
}
