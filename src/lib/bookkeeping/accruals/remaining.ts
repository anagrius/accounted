import { roundOre } from '@/lib/money'

/**
 * What is left of a periodisering: the schedule's total minus the months
 * already posted. The months not yet posted share it when the schedule is
 * re-planned (replanPendingInstallments), and it is what "Ändra
 * periodisering" and the periodiseringar page show as left. Client-safe;
 * amounts are read with Number() since a numeric column can arrive as text.
 *
 * Counted in whole öre: on a total near the numeric(15, 2) ceiling a float
 * sum of the posted months drifts by an öre, and the re-plan's months would
 * then not add up to the total.
 */
export function accrualRemaining(
  totalAmount: number,
  installments: readonly { status: string; amount: number }[],
): number {
  const postedOre = installments
    .filter((i) => i.status === 'posted')
    .reduce((sum, i) => sum + wholeOre(i.amount), 0)
  return (wholeOre(totalAmount) - postedOre) / 100
}

function wholeOre(amount: number): number {
  return Math.round(roundOre(Number(amount)) * 100)
}
