export default {
  rule: 'accrual-remaining',
  says: 'What is left of a periodisering is its total minus the months already posted: what the months not yet posted share when it is re-planned, and what every view shows as left.',
  home: 'src/lib/bookkeeping/accruals/remaining.ts: accrualRemaining',
  why: 'The re-plan computed it on the server while the "Ändra periodisering" dialog read it only from the dry run, so the dialog said 0 kr left until a change was made.',
  match: [
    // A schedule's total with something taken off it by hand.
    /\b(?:total_amount|totalAmount)\)?\s*-\s*[\w(]/,
  ],
  sanctioned: ['lib/bookkeeping/accruals/remaining.ts'],
  // Where a schedule's total is read; total_amount elsewhere (a dividend, an invoice) is another rule.
  scan: [
    'app/(dashboard)/bookkeeping/periodiseringar',
    'app/api/bookkeeping/accruals',
    'app/api/v1/companies/[companyId]/accrual-schedules',
    'components/bookkeeping',
    'lib/bookkeeping/accruals',
    'lib/operations/accrual-schedules.ts',
  ],
}
