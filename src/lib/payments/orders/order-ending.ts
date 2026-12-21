/**
 * Why a payment order stands where it does, read from its history
 * (payment_order_events, append-only): who cancelled a cancelled order, and
 * how its latest BankID signing ended when it ended without a signature.
 *
 * The order row alone does not say. A cancel made in Accounted after the bank
 * held the payment leaves CANC as provider_status, the code the bank also
 * gives a payment it closed itself, so a person or an agent reading the row
 * takes their own cancel for the bank's. A BankID that ended unsigned sends
 * the order back to approved with nothing on the row saying why.
 *
 * Advisory, like the approval note: the callers leave the answer out when the
 * read fails, never the orders.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'

/**
 * person: a user of the company cancelled it in Accounted, in the app or
 * through their API key or agent. bank: the bank closed the payment and
 * nobody here had asked it to. accounted: Accounted cancelled it by itself,
 * because it was no longer needed (its invoice closed, a new payment replaced
 * the draft, its salary run was recalled) or because it stopped the signing
 * the payment was in and asked the bank to cancel it.
 */
export type PaymentOrderCancelledBy = 'person' | 'bank' | 'accounted'

/**
 * A BankID signing that ended without a signature: the bank's code for it, or
 * Accounted's own when Accounted ended it (SIGNING_ABANDONED,
 * ORDER_MOVED_DURING_SIGNING_START), and when.
 */
export interface PaymentOrderSigningFailure {
  code: string
  at: string
}

export interface PaymentOrderEnding {
  /** On a cancelled order, who cancelled it; null on every other status, and when the history does not say. */
  cancelled_by: PaymentOrderCancelledBy | null
  /** The order's latest signing, when it ended without a signature and none has started since. */
  last_signing_failure: PaymentOrderSigningFailure | null
}

export const NO_ENDING: PaymentOrderEnding = { cancelled_by: null, last_signing_failure: null }

/**
 * The statuses whose history is read. An order the bank accepted, paid,
 * rejected or failed has its answer on the row (signed_at, provider_error_code).
 */
const READ_STATUSES: ReadonlySet<string> = new Set(['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'cancelled'])

/** Ids per read: they travel in the query string, and 200 UUIDs reach an 8 KB proxy limit. */
const IDS_PER_READ = 150

/** The order events that put it in a signing: each names the signing (batch_id). */
const JOINS_SIGNING: ReadonlySet<string> = new Set(['submitted', 'rebatched', 'recreated_after_expired_signing'])

/**
 * A cancel Accounted made by itself, by the reason its 'cancelled' event
 * carries: release_payment_order when the invoice no longer needs paying
 * (invoice_<status>, invoice_missing, invoice_credit_note,
 * amount_exceeds_remaining), the salary run recall (salary_run_recalled), and
 * a new draft replacing an old one (replaced_by_new_draft).
 */
function cancelledByAccounted(detail: Record<string, unknown>): boolean {
  if (detail.replaced_by_new_draft === true) return true
  const reason = detail.reason
  return typeof reason === 'string' && (reason.startsWith('invoice_') || reason === 'amount_exceeds_remaining' || reason === 'salary_run_recalled')
}

/**
 * The code of a signing-level 'error' event that ended a BankID without a
 * signature, or null for any other error. The signing poll writes the bank's
 * code (SCA_FAILED when it gave none) under stage signing, a second signatory's
 * under second_signature, a start the bank refused under start, and under start
 * too Accounted's own ORDER_MOVED_DURING_SIGNING_START, a signing it ended
 * because a payment in it moved while BankID started; the status sync writes
 * SIGNING_ABANDONED with the bank's code, when it gave one, beside it.
 */
export function signingFailureCode(detail: Record<string, unknown>): string | null {
  const code = typeof detail.code === 'string' ? detail.code : null
  if (!code) return null
  if (code === 'SIGNING_ABANDONED') return typeof detail.provider_code === 'string' ? detail.provider_code : code
  return detail.stage === 'signing' || detail.stage === 'second_signature' || detail.stage === 'start' ? code : null
}

interface OrderEventRow {
  payment_order_id: string
  batch_id: string | null
  event_type: string
  to_status: string | null
  detail: Record<string, unknown> | null
  occurred_at: string
}

interface SigningEventRow {
  batch_id: string
  event_type: string
  detail: Record<string, unknown> | null
  occurred_at: string
}

/**
 * Who asked the bank to cancel the order's payment, by an event that records
 * the asking, or null for any other event. A person's cancel and Accounted's
 * for a closed invoice (cancelForClosedInvoice) write cancel_requested. A
 * signing Accounted stopped (cancelAndRelease: a failed BankID, a signing that
 * cannot go on) writes, when the bank does not confirm the cancel at once, an
 * error BANK_CANCEL_NOT_CONFIRMED naming the stop's reason; the one a
 * person's cancel writes names none, its cancel_requested comes first.
 */
function cancelAskedBy(event: OrderEventRow): PaymentOrderCancelledBy | null {
  if (event.event_type === 'cancel_requested') return event.detail?.source === 'invoice_closed' ? 'accounted' : 'person'
  const detail = event.detail ?? {}
  if (event.event_type === 'error' && detail.code === 'BANK_CANCEL_NOT_CONFIRMED' && typeof detail.reason === 'string') return 'accounted'
  return null
}

/**
 * Who cancelled, from one order's events in the order they happened, and when
 * the order left its signing by it: the asking, when a cancel was asked of the
 * bank, else the cancel itself.
 */
function cancelOf(events: readonly OrderEventRow[]): { by: PaymentOrderCancelledBy; at: string } | null {
  let lastCancel = -1
  let lastJoin = -1
  events.forEach((event, i) => {
    if (event.to_status === 'cancelled') lastCancel = i
    else if (JOINS_SIGNING.has(event.event_type)) lastJoin = i
  })
  if (lastCancel < 0) return null
  const cancel = events[lastCancel]!
  if (cancel.event_type === 'cancelled') return { by: cancelledByAccounted(cancel.detail ?? {}) ? 'accounted' : 'person', at: cancel.occurred_at }
  // The bank closed it (status_changed): on a cancel asked here since the
  // payment went to the bank, else by itself. A person's asking wins over
  // Accounted's after it, from their first: a BankID left pending after their
  // cancel ends unsigned, and Accounted then asks the bank again.
  let person: { by: PaymentOrderCancelledBy; at: string } | null = null
  let asked: { by: PaymentOrderCancelledBy; at: string } | null = null
  for (const event of events.slice(lastJoin + 1, lastCancel)) {
    const by = cancelAskedBy(event)
    if (by === 'person') person ??= { by, at: event.occurred_at }
    else if (by) asked = { by, at: event.occurred_at }
  }
  return person ?? asked ?? { by: 'bank', at: cancel.occurred_at }
}

/** The signing an order was last put in, and when. */
function latestSigning(events: readonly OrderEventRow[]): { batchId: string; joinedAt: string } | null {
  const join = events.filter((event) => event.batch_id && JOINS_SIGNING.has(event.event_type)).pop()
  return join ? { batchId: join.batch_id!, joinedAt: join.occurred_at } : null
}

/** How a signing's latest BankID ended, when it ended without a signature and none started after it. */
function failureOf(events: readonly SigningEventRow[]): PaymentOrderSigningFailure | null {
  let failure: PaymentOrderSigningFailure | null = null
  for (const event of events) {
    if (event.event_type === 'signing_started') failure = null
    else {
      const code = signingFailureCode(event.detail ?? {})
      if (code) failure = { code, at: event.occurred_at }
    }
  }
  return failure
}

/**
 * Who cancelled each cancelled order, and how each order's latest signing
 * ended when it ended unsigned, for the orders given. Only orders with an
 * answer are in the map. Throws when the history cannot be read.
 */
export async function paymentOrderEndings(
  supabase: SupabaseClient,
  companyId: string,
  orders: ReadonlyArray<{ id: string; status: string }>,
): Promise<Map<string, PaymentOrderEnding>> {
  const endings = new Map<string, PaymentOrderEnding>()
  const read = orders.filter((order) => READ_STATUSES.has(order.status))
  if (read.length === 0) return endings
  const status = new Map(read.map((order) => [order.id, order.status]))

  const byOrder = new Map<string, OrderEventRow[]>()
  for (const ids of chunk(read.map((order) => order.id), IDS_PER_READ)) {
    const events = await fetchAllRows<OrderEventRow>(({ from, to }) =>
      supabase
        .from('payment_order_events')
        .select('payment_order_id, batch_id, event_type, to_status, detail, occurred_at')
        .eq('company_id', companyId)
        .in('payment_order_id', ids)
        .or('event_type.in.(submitted,rebatched,recreated_after_expired_signing,cancel_requested,cancelled,error),to_status.eq.cancelled')
        .order('occurred_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const event of events) byOrder.set(event.payment_order_id, [...(byOrder.get(event.payment_order_id) ?? []), event])
  }

  const signingOf = new Map<string, { batchId: string; joinedAt: string; leftAt: string | null }>()
  for (const [orderId, events] of byOrder) {
    const cancel = status.get(orderId) === 'cancelled' ? cancelOf(events) : null
    const signing = latestSigning(events)
    if (signing) signingOf.set(orderId, { ...signing, leftAt: cancel?.at ?? null })
    if (cancel) endings.set(orderId, { ...NO_ENDING, cancelled_by: cancel.by })
  }

  const bySigning = new Map<string, SigningEventRow[]>()
  const batchIds = [...new Set([...signingOf.values()].map((signing) => signing.batchId))]
  for (const ids of chunk(batchIds, IDS_PER_READ)) {
    const events = await fetchAllRows<SigningEventRow>(({ from, to }) =>
      supabase
        .from('payment_order_events')
        .select('batch_id, event_type, detail, occurred_at')
        .eq('company_id', companyId)
        .in('batch_id', ids)
        .is('payment_order_id', null)
        .in('event_type', ['signing_started', 'error'])
        .order('occurred_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const event of events) bySigning.set(event.batch_id, [...(bySigning.get(event.batch_id) ?? []), event])
  }

  for (const [orderId, signing] of signingOf) {
    // Only what happened to the signing while the order was in it: a BankID
    // that ended after the order was cancelled out of it is not the order's.
    const joined = Date.parse(signing.joinedAt)
    const left = signing.leftAt ? Date.parse(signing.leftAt) : Number.POSITIVE_INFINITY
    const failure = failureOf(
      (bySigning.get(signing.batchId) ?? []).filter((event) => {
        const at = Date.parse(event.occurred_at)
        return at >= joined && at <= left
      }),
    )
    if (failure) endings.set(orderId, { ...(endings.get(orderId) ?? NO_ENDING), last_signing_failure: failure })
  }
  return endings
}
