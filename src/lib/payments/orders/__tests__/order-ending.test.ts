import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { paymentOrderEndings, signingFailureCode } from '../order-ending'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

type Event = { batch_id?: string | null; event_type: string; to_status?: string | null; detail?: Record<string, unknown>; occurred_at: string }

/** The order's events as the first read answers them, oldest first. */
function orderEvents(orderId: string, events: Event[]) {
  return events.map((e) => ({ payment_order_id: orderId, batch_id: e.batch_id ?? null, to_status: e.to_status ?? null, detail: e.detail ?? {}, event_type: e.event_type, occurred_at: e.occurred_at }))
}

/** The signings' own events (no order), as the second read answers them, oldest first. */
function signingEvents(events: Array<{ batch_id: string; event_type: string; detail?: Record<string, unknown>; occurred_at: string }>) {
  return events.map((e) => ({ ...e, detail: e.detail ?? {} }))
}

const t = (hhmm: string) => `2026-12-20T${hhmm}:00+00:00`

beforeEach(() => reset())

describe('paymentOrderEndings', () => {
  it('names a person when the order was cancelled in Accounted while its BankID waited, though the bank answers CANC', async () => {
    // A BankID that ended unsigned, the same order signed anew in a new signing, then cancelled here before it was signed.
    enqueue({
      data: orderEvents('o1', [
        { event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('13:47') },
        { event_type: 'submitted', to_status: 'submitted', batch_id: 'b2', occurred_at: t('14:54') },
        { event_type: 'cancel_requested', occurred_at: t('14:56') },
        { event_type: 'cancelled', to_status: 'cancelled', detail: { provider_payment_id: 'p2' }, occurred_at: t('14:57') },
      ]),
    })
    enqueue({ data: signingEvents([{ batch_id: 'b2', event_type: 'signing_started', occurred_at: t('14:55') }]) })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'cancelled' }])

    // The failed BankID belongs to the earlier signing: the latest one ended in the cancel.
    expect(endings.get('o1')).toEqual({ cancelled_by: 'person', last_signing_failure: null })
    expect(findCalls('payment_order_events', 'in')).toContainEqual(['batch_id', ['b2']])
  })

  it('gives the bank code of a BankID that ended unsigned on an order back to approved', async () => {
    enqueue({ data: orderEvents('o1', [{ event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('13:47') }]) })
    enqueue({
      data: signingEvents([
        { batch_id: 'b1', event_type: 'signing_started', occurred_at: t('13:47') },
        { batch_id: 'b1', event_type: 'error', detail: { code: 'SCA_FAILED', stage: 'signing' }, occurred_at: t('13:50') },
      ]),
    })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'approved' }])

    expect(endings.get('o1')).toEqual({ cancelled_by: null, last_signing_failure: { code: 'SCA_FAILED', at: t('13:50') } })
  })

  it('says nothing of a failed BankID once a new one has started on the signing', async () => {
    enqueue({ data: orderEvents('o1', [{ event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('13:47') }]) })
    enqueue({
      data: signingEvents([
        { batch_id: 'b1', event_type: 'error', detail: { code: 'SIGNING_SESSION_EXPIRED', stage: 'start' }, occurred_at: t('13:48') },
        { batch_id: 'b1', event_type: 'signing_started', occurred_at: t('13:49') },
      ]),
    })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'awaiting_signature' }])

    expect(endings.has('o1')).toBe(false)
  })

  it('does not give a cancelled order the failure of a BankID that ended after it was cancelled out of the signing', async () => {
    // A basket of two: this order cancelled here while the BankID waited, which then ended unsigned for the other.
    enqueue({
      data: orderEvents('o1', [
        { event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('14:00') },
        { event_type: 'cancel_requested', occurred_at: t('14:02') },
        { event_type: 'cancelled', to_status: 'cancelled', occurred_at: t('14:02') },
      ]),
    })
    enqueue({
      data: signingEvents([
        { batch_id: 'b1', event_type: 'signing_started', occurred_at: t('14:01') },
        { batch_id: 'b1', event_type: 'error', detail: { code: 'SCA_FAILED', stage: 'signing' }, occurred_at: t('14:05') },
      ]),
    })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'cancelled' }])

    expect(endings.get('o1')).toEqual({ cancelled_by: 'person', last_signing_failure: null })
  })

  it('names the person whose cancel the bank did not confirm, though Accounted asked again when their BankID then ended', async () => {
    enqueue({
      data: orderEvents('o1', [
        { event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('14:00') },
        { event_type: 'cancel_requested', occurred_at: t('14:02') },
        { event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled' }, occurred_at: t('14:02') },
        { event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled', reason: 'SCA_FAILED' }, occurred_at: t('14:06') },
        { event_type: 'status_changed', to_status: 'cancelled', occurred_at: t('14:20') },
      ]),
    })
    enqueue({
      data: signingEvents([
        { batch_id: 'b1', event_type: 'signing_started', occurred_at: t('14:01') },
        { batch_id: 'b1', event_type: 'error', detail: { code: 'SCA_FAILED', stage: 'signing' }, occurred_at: t('14:05') },
      ]),
    })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'cancelled' }])

    // The BankID ended after the person's cancel: it is not why the order ended.
    expect(endings.get('o1')).toEqual({ cancelled_by: 'person', last_signing_failure: null })
  })

  it('keeps the failed BankID that made Accounted stop the signing, beside its cancel', async () => {
    enqueue({
      data: orderEvents('o1', [
        { event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('14:00') },
        { event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled', reason: 'SCA_FAILED' }, occurred_at: t('14:06') },
        { event_type: 'status_changed', to_status: 'cancelled', occurred_at: t('14:20') },
      ]),
    })
    enqueue({
      data: signingEvents([
        { batch_id: 'b1', event_type: 'signing_started', occurred_at: t('14:01') },
        { batch_id: 'b1', event_type: 'error', detail: { code: 'SCA_FAILED', stage: 'signing' }, occurred_at: t('14:05') },
      ]),
    })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'cancelled' }])

    expect(endings.get('o1')).toEqual({ cancelled_by: 'accounted', last_signing_failure: { code: 'SCA_FAILED', at: t('14:05') } })
  })

  it('counts only what happened to the signing after the order was put in it', async () => {
    enqueue({ data: orderEvents('o1', [{ event_type: 'rebatched', batch_id: 'b1', occurred_at: t('14:00') }]) })
    enqueue({ data: signingEvents([{ batch_id: 'b1', event_type: 'error', detail: { code: 'SCA_FAILED', stage: 'signing' }, occurred_at: t('13:50') }]) })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'submitted' }])

    expect(endings.has('o1')).toBe(false)
  })

  it.each([
    ['nobody here asked: the bank', [], 'bank'],
    ['a person asked for the cancel first', [{ event_type: 'cancel_requested', occurred_at: t('10:05') }], 'person'],
    ['Accounted asked, the invoice having closed', [{ event_type: 'cancel_requested', detail: { source: 'invoice_closed' }, occurred_at: t('10:05') }], 'accounted'],
    // A signing Accounted stopped (its BankID ended unsigned) asked the bank to cancel, unconfirmed at first.
    [
      'Accounted asked, stopping the signing',
      [{ event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled', reason: 'SCA_FAILED' }, occurred_at: t('10:05') }],
      'accounted',
    ],
    // The unconfirmed cancel of a person's own request names no reason: their cancel_requested decides.
    [
      'a person asked, the bank not confirming at once',
      [
        { event_type: 'cancel_requested', occurred_at: t('10:04') },
        { event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled' }, occurred_at: t('10:05') },
      ],
      'person',
    ],
    // Some other error on the order asks nothing of the bank.
    ['an error that asked no cancel', [{ event_type: 'error', detail: { code: 'PAYMENT_CREATE_FAILED' }, occurred_at: t('10:05') }], 'bank'],
  ] as const)('a payment the bank closed: %s', async (_name, asked, expected) => {
    enqueue({
      data: orderEvents('o1', [
        // A cancel asked for an earlier payment of the order says nothing of this one.
        { event_type: 'cancel_requested', occurred_at: t('09:00') },
        { event_type: 'submitted', to_status: 'submitted', batch_id: 'b1', occurred_at: t('10:00') },
        ...asked,
        { event_type: 'status_changed', to_status: 'cancelled', occurred_at: t('10:10') },
      ]),
    })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'cancelled' }])

    expect(endings.get('o1')?.cancelled_by).toBe(expected)
  })

  it.each([
    [{ reason: 'invoice_paid' }, 'accounted'],
    [{ reason: 'invoice_missing' }, 'accounted'],
    [{ reason: 'amount_exceeds_remaining' }, 'accounted'],
    [{ reason: 'salary_run_recalled' }, 'accounted'],
    [{ replaced_by_new_draft: true }, 'accounted'],
    [{ reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE', released_unsigned: true }, 'person'],
    [{ resolution: 'not_at_bank', by: 'person' }, 'person'],
    [{}, 'person'],
  ] as const)('a cancel made here with %o was made by %s', async (detail, expected) => {
    enqueue({ data: orderEvents('o1', [{ event_type: 'cancelled', to_status: 'cancelled', detail, occurred_at: t('10:00') }]) })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status: 'cancelled' }])

    expect(endings.get('o1')).toEqual({ cancelled_by: expected, last_signing_failure: null })
  })

  it('reads no history for orders whose answer is on the row', async () => {
    const endings = await paymentOrderEndings(supabase as never, 'company-1', [
      { id: 'o1', status: 'executed' },
      { id: 'o2', status: 'accepted' },
      { id: 'o3', status: 'rejected' },
      { id: 'o4', status: 'failed' },
    ])

    expect(endings.size).toBe(0)
    expect(findCalls('payment_order_events', 'select')).toEqual([])
  })

  it('reads the history 150 orders at a time, so the ids fit in the query string', async () => {
    const orders = Array.from({ length: 200 }, (_, i) => ({ id: `o${i}`, status: 'cancelled' }))
    enqueue({ data: orderEvents('o0', [{ event_type: 'cancelled', to_status: 'cancelled', occurred_at: t('10:00') }]) })
    enqueue({ data: orderEvents('o150', [{ event_type: 'status_changed', to_status: 'cancelled', occurred_at: t('10:00') }]) })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', orders)

    const reads = findCalls('payment_order_events', 'in').filter(([column]) => column === 'payment_order_id').map(([, ids]) => (ids as string[]).length)
    expect(reads).toEqual([150, 50])
    expect(endings.get('o0')?.cancelled_by).toBe('person')
    expect(endings.get('o150')?.cancelled_by).toBe('bank')
  })
})

describe('signingFailureCode', () => {
  it.each([
    [{ code: 'SCA_FAILED', stage: 'signing' }, 'SCA_FAILED'],
    [{ code: 'SIGNING_SESSION_PSU_CANCELLED', stage: 'second_signature' }, 'SIGNING_SESSION_PSU_CANCELLED'],
    [{ code: 'SCA_REDIRECT_UNSUPPORTED', stage: 'start' }, 'SCA_REDIRECT_UNSUPPORTED'],
    // Accounted's own: it ended the signing because a payment in it moved while BankID started.
    [{ code: 'ORDER_MOVED_DURING_SIGNING_START', stage: 'start' }, 'ORDER_MOVED_DURING_SIGNING_START'],
    // The status sync: the bank's own code when it gave one.
    [{ code: 'SIGNING_ABANDONED', provider_code: 'SIGNING_SESSION_EXPIRED' }, 'SIGNING_SESSION_EXPIRED'],
    [{ code: 'SIGNING_ABANDONED', provider_code: null }, 'SIGNING_ABANDONED'],
    // Not how a BankID ended: a restart the bank refused, a payment it refused, an unconfirmed cancel.
    [{ code: 'SIGNING_NOT_REPEATABLE', stage: 'restart' }, null],
    [{ code: 'FORMAT_ERROR', stage: 'payment_refused' }, null],
    [{ code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'no_answer' }, null],
  ] as const)('%o reads as %s', (detail, expected) => {
    expect(signingFailureCode(detail)).toBe(expected)
  })
})

describe('codes Accounted writes itself', () => {
  // Without its own text, a code of Accounted's reads on Betalningar as "the bank's code".
  it.each(['SIGNING_ABANDONED', 'ORDER_MOVED_DURING_SIGNING_START'])('%s has its own line in sv and en', (code) => {
    for (const messages of [sv, en]) {
      expect((messages.bank_payments as Record<string, string>)[`signing_failure_${code}`]).toBeTruthy()
    }
  })
})
