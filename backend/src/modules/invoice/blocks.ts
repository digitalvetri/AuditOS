import type { Prisma } from '@prisma/client'

export interface BlockSpec { key: string; enabled?: boolean }

/**
 * The reference document's order, used when an invoice carries no config. It
 * still has Ship To because invoices issued before that block was dropped were
 * printed with it, and must keep printing the same.
 */
const LEGACY_BLOCKS: BlockSpec[] = [
  'company_header', 'invoice_title', 'invoice_meta', 'bill_to', 'ship_to',
  'items_table', 'total_in_words', 'notes', 'tax_summary',
  'bank_details', 'signature', 'footer',
].map((key) => ({ key, enabled: true }))

export function readBlocks(raw: unknown): BlockSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) return LEGACY_BLOCKS
  return (raw as BlockSpec[]).filter((b) => b && typeof b.key === 'string')
}

/**
 * The firm bills services, so there is nothing to ship: every invoice written
 * or sent from now on carries Bill To only. Applied on the server because
 * recurring and quotation invoices copy the layout of an earlier invoice.
 */
export function withoutShipTo(raw: unknown): BlockSpec[] {
  return readBlocks(raw).filter((b) => b.key !== 'ship_to')
}

export const blocksForStorage = (raw: unknown) => withoutShipTo(raw) as unknown as Prisma.InputJsonValue
