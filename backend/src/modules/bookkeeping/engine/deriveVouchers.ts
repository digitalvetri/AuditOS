/**
 * Voucher derivation from a mapped register (BOOKKEEPING-REBUILD §3.2).
 *
 * Take one flat row from the client's Sales or Purchase register, plus
 * the saved column mapping, and produce a balanced voucher shape that
 * the existing posting engine can consume in Step 3. Nothing here writes
 * to the ledger — this is a pure function over the row data and a
 * snapshot of the company's ledgers, so it can be run for the preview
 * screen without side effects.
 *
 * The output has three parts, each with a different downstream owner:
 *   • vouchers  — the derived debit/credit lines, one row = one voucher
 *   • proposals — party names seen in the file that aren't matched to
 *                 an existing ledger, with any fuzzy candidates attached
 *   • flags     — per-row issues the preview screen surfaces
 *                 (foreign×rate mismatch, missing date, etc.)
 *
 * Empty rows are silently skipped — clients pad their sheets.
 */
import { Prisma } from '@prisma/client'
import { foreignMatchesBase } from './currency.js'
import {
  findFuzzyMatches,
  normalizeParty,
  type FuzzyMatch,
  type MatchCandidate,
} from './partyMatch.js'
import { colLetterToIndex, type MappableField } from '../services/BookkeepingImportService.js'

const FUZZY_THRESHOLD = 0.85

export type DerivedVoucherType = 'sales' | 'purchase' | 'receipt' | 'payment'

export interface DerivedEntry {
  side: 'dr' | 'cr'
  role:
    | 'party'
    | 'sales'
    | 'purchase'
    | 'cgst_output'
    | 'sgst_output'
    | 'igst_output'
    | 'cgst_input'
    | 'sgst_input'
    | 'igst_input'
    | 'cess'
    | 'tds'
    | 'tcs'
    | 'discount'
    | 'round_off'
    | 'freight'
    | 'bank'
    | 'cash'
  /**
   * The ledger this line will post to. `null` when the party ledger is a
   * proposal that has not yet been created — the preview UI shows the
   * party name and the operator resolves it before commit.
   */
  ledgerId: string | null
  /** Fallback label the UI shows when `ledgerId` is null. */
  displayLabel: string
  amountPaise: number
}

export interface DerivedVoucher {
  /** 1-based row number in the source sheet, for the "which row?" link in the UI. */
  rowNumber: number
  type: DerivedVoucherType
  date: string | null
  invoiceOrBillNo: string | null
  /** Reference number carried on the source row — e.g. customer PO,
   *  supplier quote. Distinct from invoiceOrBillNo so re-import keys
   *  stay correct. Null when the file has no reference column. */
  referenceNumber: string | null
  /** Free-text narration the operator mapped from the file. Overrides
   *  the default "Imported from <file>" string at commit time. */
  narration: string | null
  /** 2-digit state code (GSTR1 column). Null when not mapped. */
  placeOfSupply: string | null
  /** Reverse-charge flag from the row — truthy if the cell parses as
   *  Y / Yes / 1 / true. Flips output taxes to input taxes on sales rows. */
  reverseCharge: boolean
  partyName: string
  partyLedgerId: string | null
  currency: string
  foreignAmountMinor: number | null
  exchangeRate: string | null
  totalPaise: number
  balanced: boolean
  entries: DerivedEntry[]
}

export type FlagKind =
  | 'foreign_base_mismatch'
  | 'missing_date'
  | 'missing_party'
  | 'missing_amount'
  | 'unbalanced'
  | 'no_sales_ledger'
  | 'no_purchase_ledger'
  | 'no_bank_or_cash_ledger'
  | 'unknown_override_ledger'

export interface RowFlag {
  rowNumber: number
  kind: FlagKind
  message: string
}

export interface PartyProposal {
  name: string
  normalizedName: string
  group: 'sundry_debtors' | 'sundry_creditors'
  occurrenceCount: number
  fuzzyMatches: FuzzyMatch[]
}

export interface DerivedBatch {
  vouchers: DerivedVoucher[]
  proposals: PartyProposal[]
  flags: RowFlag[]
  totals: {
    rowsScanned: number
    rowsDerived: number
    totalPaise: number
    currencies: string[]
  }
}

// --- Ledger snapshot ---------------------------------------------------

/**
 * The subset of the company's ledger book the deriver needs. Passed in
 * so this file has no Prisma dependency and can be unit-tested against
 * a hand-written snapshot.
 */
export interface LedgerSnapshot {
  parties: MatchCandidate[] // Sundry Debtors / Creditors — anything party-shaped
  /** Every ledger under Sales Accounts — lets a `sales_ledger` column
   *  override route the row to a specific one (e.g. "Sales — Services"). */
  salesLedgers: MatchCandidate[]
  /** Every ledger under Purchase Accounts — same override purpose. */
  purchaseLedgers: MatchCandidate[]
  /** Every ledger under Bank Accounts / Cash-in-Hand — receipt/payment
   *  rows pick one by name via `bank_ledger` / `cash_ledger`. */
  bankLedgers: MatchCandidate[]
  cashLedgers: MatchCandidate[]
  salesLedgerId: string | null
  purchaseLedgerId: string | null
  cgstOutputLedgerId: string | null
  sgstOutputLedgerId: string | null
  igstOutputLedgerId: string | null
  cessOutputLedgerId: string | null
  cgstInputLedgerId: string | null
  sgstInputLedgerId: string | null
  igstInputLedgerId: string | null
  cessInputLedgerId: string | null
  /** TDS payable + TCS payable — Duties & Taxes. Seeded by bootstrap. */
  tdsLedgerId: string | null
  tcsLedgerId: string | null
  /** Reconciliation lines — Indirect Expenses (Discount Allowed / Round
   *  Off / Freight Outward). Seeded by bootstrap so a row with any of
   *  these columns mapped posts cleanly. */
  discountLedgerId: string | null
  roundOffLedgerId: string | null
  freightLedgerId: string | null
}

// --- Row shape ---------------------------------------------------------

export interface DeriveOptions {
  target: 'sales_register' | 'purchase_register' | 'receipt_register' | 'payment_register'
  columnMap: Record<string, MappableField>
  headerRow: number
  dateFormat: string
  currencyAliases: Record<string, string>
  ledgers: LedgerSnapshot
}

/**
 * `rows[0]` is the FIRST data row (i.e. the caller has already dropped
 * the header). The `rowNumber` we surface in flags starts at
 * `headerRow + 1` so it matches what the operator sees in Excel.
 */
export function deriveBatch(rows: string[][], opts: DeriveOptions): DerivedBatch {
  const vouchers: DerivedVoucher[] = []
  const flags: RowFlag[] = []
  const partyCounts = new Map<string, { name: string; count: number }>()
  const currencies = new Set<string>()
  let totalPaise = 0

  const indexByField = buildIndexByField(opts.columnMap)
  const type: DerivedVoucherType =
    opts.target === 'sales_register'    ? 'sales'    :
    opts.target === 'purchase_register' ? 'purchase' :
    opts.target === 'receipt_register'  ? 'receipt'  :
    'payment'

  let rowsScanned = 0
  let rowsDerived = 0
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row || row.every((c) => !c || c.trim() === '')) continue // empty
    rowsScanned++
    const rowNumber = opts.headerRow + 1 + i

    const raw = extractRow(row, indexByField)
    const rowFlags = validateRow(rowNumber, raw, type, opts.ledgers)
    if (rowFlags.some((f) => f.kind === 'missing_amount' || f.kind === 'missing_date')) {
      flags.push(...rowFlags)
      continue // cannot derive a voucher without date + amount
    }
    flags.push(...rowFlags)

    const currency = resolveCurrency(raw.currency, opts.currencyAliases)
    currencies.add(currency)

    const foreignBaseFlag = checkForeignVsBase(rowNumber, raw, currency)
    if (foreignBaseFlag) flags.push(foreignBaseFlag)

    const amountPaise = raw.amountInrPaise ?? raw.totalPaise ?? 0
    // Discount reduces the taxable value — the sheet's `taxable_value`
    // column (when mapped) is already net-of-discount by convention, so
    // we only subtract when the operator did NOT map taxable_value.
    const taxableFromTotal = amountPaise - sumTaxes(raw) - raw.tdsPaise - raw.tcsPaise
      - raw.freightPaise - raw.roundOffPaise + raw.discountPaise
    const taxableValue = raw.taxableValuePaise ?? taxableFromTotal

    const partyName = extractPartyName(type, raw)
    if (partyName) {
      const key = normalizeParty(partyName)
      const existing = partyCounts.get(key)
      if (existing) existing.count++
      else partyCounts.set(key, { name: partyName, count: 1 })
    }

    const partyLedgerId = resolvePartyLedger(partyName, opts.ledgers.parties)

    const buildCtx: BuildContext = {
      type,
      raw,
      totalPaise: amountPaise,
      taxableValue,
      partyLedgerId,
      partyName,
      ledgers: opts.ledgers,
    }
    const entries = buildEntries(buildCtx)
    // Routing overrides that resolved to an existing ledger produce a
    // readable flag so the preview can show "will auto-create X" ahead
    // of commit.
    const overrideFlag = checkOverrides(rowNumber, raw, opts.ledgers)
    if (overrideFlag) flags.push(overrideFlag)
    const balanced = isBalanced(entries)
    if (!balanced) {
      flags.push({ rowNumber, kind: 'unbalanced',
        message: `Row ${rowNumber}: entries do not balance (Dr ≠ Cr). Check the amount/tax columns.` })
    }

    vouchers.push({
      rowNumber,
      type,
      date: raw.date,
      invoiceOrBillNo: raw.voucherNo ?? raw.invoiceNo ?? raw.billNo ?? null,
      referenceNumber: raw.referenceNo,
      narration: raw.narration ?? raw.description,
      placeOfSupply: raw.placeOfSupply,
      reverseCharge: raw.reverseCharge,
      partyName,
      partyLedgerId,
      currency,
      foreignAmountMinor: raw.foreignAmountMinor ?? null,
      exchangeRate: raw.exchangeRate ?? null,
      totalPaise: amountPaise,
      balanced,
      entries,
    })
    rowsDerived++
    totalPaise += amountPaise
  }

  // Compile party proposals — every party seen in the file that did NOT
  // resolve to an existing ledger. Fuzzy candidates attached per §3.3.
  // Proposal group routes by voucher type: sales/receipt → debtor;
  // purchase/payment → creditor. The latter two were previously impossible
  // to reach because receipt/payment were a stub.
  const proposals: PartyProposal[] = []
  const group: PartyProposal['group'] =
    type === 'sales' || type === 'receipt' ? 'sundry_debtors' : 'sundry_creditors'
  for (const [normalized, { name, count }] of partyCounts) {
    const partyLedgerId = resolvePartyLedger(name, opts.ledgers.parties)
    if (partyLedgerId) continue // already an exact match, no proposal needed
    const fuzzyMatches = findFuzzyMatches(name, opts.ledgers.parties, { threshold: FUZZY_THRESHOLD })
    proposals.push({ name, normalizedName: normalized, group, occurrenceCount: count, fuzzyMatches })
  }

  return {
    vouchers,
    proposals,
    flags,
    totals: {
      rowsScanned,
      rowsDerived,
      totalPaise,
      currencies: [...currencies].sort(),
    },
  }
}

// --- Helpers -----------------------------------------------------------

/**
 * The column → field map is stored as `{ A: "date", B: "invoice_no", ... }`
 * but derivation needs the inverse: field → column index (0-based).
 * A field that isn't mapped is not present in the returned record.
 */
function buildIndexByField(map: Record<string, MappableField>): Partial<Record<MappableField, number>> {
  const out: Partial<Record<MappableField, number>> = {}
  for (const [letter, field] of Object.entries(map)) {
    if (field === 'ignore') continue
    out[field] = colLetterToIndex(letter) - 1
  }
  return out
}

interface RawRow {
  date: string | null
  voucherNo: string | null
  invoiceNo: string | null
  billNo: string | null
  referenceNo: string | null
  narration: string | null
  description: string | null
  customer: string | null
  supplier: string | null
  gstin: string | null
  placeOfSupply: string | null
  reverseCharge: boolean
  currency: string
  foreignAmountMinor: number | null
  exchangeRate: string | null
  amountInrPaise: number | null
  taxableValuePaise: number | null
  discountPaise: number
  freightPaise: number
  roundOffPaise: number // signed (±)
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  cessPaise: number
  tdsPaise: number
  tcsPaise: number
  totalPaise: number | null
  // Routing overrides — ledger names the operator asked to post to. When
  // set, these replace the snapshot default (and are auto-created under
  // the right primary group at commit time if missing).
  salesLedgerOverride: string | null
  purchaseLedgerOverride: string | null
  partyLedgerOverride: string | null
  bankLedgerOverride: string | null
  cashLedgerOverride: string | null
  // Line-item fields — carried on the voucher for display + reporting;
  // not used to build stock entries yet (that lives in the inventory
  // slice of §3.6).
  itemName: string | null
  hsn: string | null
  sac: string | null
}

function extractRow(row: string[], idx: Partial<Record<MappableField, number>>): RawRow {
  const cell = (f: MappableField): string => {
    const i = idx[f]
    if (i === undefined) return ''
    return (row[i] ?? '').trim()
  }
  const narration = cell('narration') || null
  const description = cell('description') || null
  return {
    date: cell('date') || null,
    voucherNo: cell('voucher_no') || null,
    invoiceNo: cell('invoice_no') || null,
    billNo: cell('bill_no') || null,
    referenceNo: cell('reference_no') || null,
    narration,
    description,
    customer: cell('customer') || null,
    supplier: cell('supplier') || null,
    gstin: cell('gstin') || null,
    placeOfSupply: cell('place_of_supply') || null,
    reverseCharge: parseFlag(cell('reverse_charge')),
    currency: cell('currency') || 'INR',
    foreignAmountMinor: toMinorUnits(cell('foreign_amount')),
    exchangeRate: cell('exchange_rate') || null,
    amountInrPaise: toPaise(cell('amount_inr')),
    taxableValuePaise: toPaise(cell('taxable_value')),
    discountPaise: toPaise(cell('discount')) ?? 0,
    freightPaise: toPaise(cell('freight')) ?? 0,
    // Round-off can be negative — the paise parser keeps the sign.
    roundOffPaise: toPaise(cell('round_off')) ?? 0,
    cgstPaise: toPaise(cell('cgst')) ?? 0,
    sgstPaise: toPaise(cell('sgst')) ?? 0,
    igstPaise: toPaise(cell('igst')) ?? 0,
    cessPaise: toPaise(cell('cess')) ?? 0,
    tdsPaise: toPaise(cell('tds')) ?? 0,
    tcsPaise: toPaise(cell('tcs')) ?? 0,
    totalPaise: toPaise(cell('total')),
    salesLedgerOverride: cell('sales_ledger') || null,
    purchaseLedgerOverride: cell('purchase_ledger') || null,
    partyLedgerOverride: cell('party_ledger') || null,
    bankLedgerOverride: cell('bank_ledger') || null,
    cashLedgerOverride: cell('cash_ledger') || null,
    itemName: cell('item_name') || null,
    hsn: cell('hsn') || null,
    sac: cell('sac') || null,
  }
}

/** Y / Yes / 1 / true / TRUE → true; everything else (including empty) → false. */
function parseFlag(raw: string): boolean {
  const s = (raw ?? '').trim().toLowerCase()
  return s === 'y' || s === 'yes' || s === '1' || s === 'true' || s === 't'
}

/**
 * Parse a currency-amount cell into integer minor units.
 * `"1050.63"` → 105063.
 * Empty string → null (so a missing column doesn't get treated as zero).
 * Anything unparseable → null.
 */
function toMinorUnits(v: string): number | null {
  if (!v || v.trim() === '') return null
  // Excel exports often carry stray currency symbols or spaces.
  const cleaned = v.replace(/[^\d.\-]/g, '')
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null
  const n = Number(cleaned)
  if (!Number.isFinite(n)) return null
  // Round to 2 decimals then to integer minor units. `88524.20769`
  // → 8852420.769 → 8852421.
  return Math.round(n * 100)
}

/** paise = minor units of INR. Alias for readability. */
function toPaise(v: string): number | null {
  return toMinorUnits(v)
}

function resolveCurrency(raw: string, aliases: Record<string, string>): string {
  const s = (raw ?? '').trim()
  if (!s) return 'INR'
  if (aliases[s]) return aliases[s]
  const upper = s.toUpperCase()
  if (/^[A-Z]{3}$/.test(upper)) return upper
  return upper
}

function sumTaxes(r: RawRow): number {
  return r.cgstPaise + r.sgstPaise + r.igstPaise + r.cessPaise
}

/**
 * Try to find the party ledger by exact name (case-insensitive) or by
 * normalised name. Fuzzy matches are deliberately NOT auto-resolved —
 * the operator decides on the proposals screen (§3.3).
 */
function resolvePartyLedger(name: string, parties: MatchCandidate[]): string | null {
  const trimmed = name.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  for (const p of parties) {
    if (p.name.trim().toLowerCase() === lower) return p.ledgerId
  }
  const target = normalizeParty(trimmed)
  for (const p of parties) {
    if (normalizeParty(p.name) === target) return p.ledgerId
  }
  return null
}

function checkForeignVsBase(rowNumber: number, r: RawRow, currency: string): RowFlag | null {
  const baseAmountPaise = r.amountInrPaise ?? r.totalPaise
  if (currency === 'INR' || !r.foreignAmountMinor || !r.exchangeRate || !baseAmountPaise) return null
  const ok = foreignMatchesBase({
    foreignAmountMinor: r.foreignAmountMinor,
    exchangeRate: r.exchangeRate,
    amountPaise: baseAmountPaise,
  })
  if (ok) return null
  const expected = new Prisma.Decimal(r.foreignAmountMinor).times(new Prisma.Decimal(r.exchangeRate)).round().toNumber()
  return {
    rowNumber,
    kind: 'foreign_base_mismatch',
    message: `Row ${rowNumber}: foreign × rate = ${expected} paise but the INR column shows ${baseAmountPaise} paise (> ₹1 off).`,
  }
}

function validateRow(rowNumber: number, r: RawRow, type: DerivedVoucherType, ledgers: LedgerSnapshot): RowFlag[] {
  const flags: RowFlag[] = []
  if (!r.date) {
    flags.push({ rowNumber, kind: 'missing_date',
      message: `Row ${rowNumber}: date column is empty.` })
  }
  if (r.amountInrPaise === null && r.totalPaise === null) {
    flags.push({ rowNumber, kind: 'missing_amount',
      message: `Row ${rowNumber}: neither the Amount (INR) nor Total column has a value.` })
  }
  const partyName = extractPartyName(type, r)
  if (!partyName) {
    const col =
      type === 'sales' || type === 'receipt' ? 'Customer' :
      'Supplier'
    flags.push({ rowNumber, kind: 'missing_party',
      message: `Row ${rowNumber}: the ${col} column is empty.` })
  }
  if (type === 'sales' && !ledgers.salesLedgerId && !r.salesLedgerOverride) {
    flags.push({ rowNumber, kind: 'no_sales_ledger',
      message: `No Sales ledger is configured on this company — create one under Sales Accounts before importing.` })
  }
  if (type === 'purchase' && !ledgers.purchaseLedgerId && !r.purchaseLedgerOverride) {
    flags.push({ rowNumber, kind: 'no_purchase_ledger',
      message: `No Purchases ledger is configured on this company — create one under Purchase Accounts before importing.` })
  }
  // Receipt / payment need a bank or cash ledger — either from the row's
  // override column or at least one existing ledger in Bank Accounts /
  // Cash-in-Hand. If none are available the row can't post.
  if ((type === 'receipt' || type === 'payment') &&
      !r.bankLedgerOverride && !r.cashLedgerOverride &&
      ledgers.bankLedgers.length === 0 && ledgers.cashLedgers.length === 0) {
    flags.push({ rowNumber, kind: 'no_bank_or_cash_ledger',
      message: `No Bank or Cash ledger exists on this company — add one under Bank Accounts or Cash-in-Hand before importing receipts / payments, or map a column to Bank/Cash ledger.` })
  }
  return flags
}

/** Context object for buildEntries — keeps the call-site tidy as the
 *  number of arguments grew beyond what a plain signature reads well. */
interface BuildContext {
  type: DerivedVoucherType
  raw: RawRow
  totalPaise: number
  taxableValue: number
  partyLedgerId: string | null
  partyName: string
  ledgers: LedgerSnapshot
}

function buildEntries(ctx: BuildContext): DerivedEntry[] {
  switch (ctx.type) {
    case 'sales':    return buildSalesEntries(ctx)
    case 'purchase': return buildPurchaseEntries(ctx)
    case 'receipt':  return buildReceiptEntries(ctx)
    case 'payment':  return buildPaymentEntries(ctx)
  }
}

function buildSalesEntries(ctx: BuildContext): DerivedEntry[] {
  const { raw: r, totalPaise, taxableValue, ledgers } = ctx
  // Reverse charge on a sales row flips tax direction (buyer owes RCM).
  // We still debit the party for the gross total; the tax lines land on
  // the INPUT side so the engine's GSTR reports reflect RCM correctly.
  const rcm = r.reverseCharge
  const entries: DerivedEntry[] = []
  entries.push(partyEntry('dr', ctx, 'customer'))
  entries.push({
    side: 'cr', role: 'sales',
    ledgerId: resolveSalesLedger(r, ledgers),
    displayLabel: r.salesLedgerOverride ?? 'Sales',
    amountPaise: taxableValue,
  })
  if (r.cgstPaise) entries.push(taxLine('cr', rcm ? 'cgst_input' : 'cgst_output',
    rcm ? ledgers.cgstInputLedgerId : ledgers.cgstOutputLedgerId,
    rcm ? 'Input CGST (RCM)' : 'Output CGST', r.cgstPaise))
  if (r.sgstPaise) entries.push(taxLine('cr', rcm ? 'sgst_input' : 'sgst_output',
    rcm ? ledgers.sgstInputLedgerId : ledgers.sgstOutputLedgerId,
    rcm ? 'Input SGST (RCM)' : 'Output SGST', r.sgstPaise))
  if (r.igstPaise) entries.push(taxLine('cr', rcm ? 'igst_input' : 'igst_output',
    rcm ? ledgers.igstInputLedgerId : ledgers.igstOutputLedgerId,
    rcm ? 'Input IGST (RCM)' : 'Output IGST', r.igstPaise))
  if (r.cessPaise) entries.push(taxLine('cr', 'cess',
    rcm ? ledgers.cessInputLedgerId : ledgers.cessOutputLedgerId,
    rcm ? 'Input Cess (RCM)' : 'Output Cess', r.cessPaise))
  if (r.freightPaise) entries.push({
    side: 'cr', role: 'freight',
    ledgerId: ledgers.freightLedgerId, displayLabel: 'Freight / Charges',
    amountPaise: r.freightPaise,
  })
  if (r.discountPaise) entries.push({
    side: 'dr', role: 'discount',
    ledgerId: ledgers.discountLedgerId, displayLabel: 'Discount Allowed',
    amountPaise: r.discountPaise,
  })
  if (r.roundOffPaise) addRoundOff(entries, r.roundOffPaise, ledgers)
  if (r.tdsPaise) entries.push({
    side: 'dr', role: 'tds',
    ledgerId: ledgers.tdsLedgerId, displayLabel: 'TDS',
    amountPaise: r.tdsPaise,
  })
  if (r.tcsPaise) entries.push({
    side: 'cr', role: 'tcs',
    ledgerId: ledgers.tcsLedgerId, displayLabel: 'TCS',
    amountPaise: r.tcsPaise,
  })
  void totalPaise
  return entries
}

function buildPurchaseEntries(ctx: BuildContext): DerivedEntry[] {
  const { raw: r, taxableValue, ledgers } = ctx
  const entries: DerivedEntry[] = []
  entries.push({
    side: 'dr', role: 'purchase',
    ledgerId: resolvePurchaseLedger(r, ledgers),
    displayLabel: r.purchaseLedgerOverride ?? 'Purchases',
    amountPaise: taxableValue,
  })
  if (r.cgstPaise) entries.push(taxLine('dr', 'cgst_input', ledgers.cgstInputLedgerId, 'Input CGST', r.cgstPaise))
  if (r.sgstPaise) entries.push(taxLine('dr', 'sgst_input', ledgers.sgstInputLedgerId, 'Input SGST', r.sgstPaise))
  if (r.igstPaise) entries.push(taxLine('dr', 'igst_input', ledgers.igstInputLedgerId, 'Input IGST', r.igstPaise))
  if (r.cessPaise) entries.push(taxLine('dr', 'cess', ledgers.cessInputLedgerId, 'Input Cess', r.cessPaise))
  if (r.freightPaise) entries.push({
    side: 'dr', role: 'freight',
    ledgerId: ledgers.freightLedgerId, displayLabel: 'Freight / Charges',
    amountPaise: r.freightPaise,
  })
  if (r.discountPaise) entries.push({
    side: 'cr', role: 'discount',
    ledgerId: ledgers.discountLedgerId, displayLabel: 'Discount Received',
    amountPaise: r.discountPaise,
  })
  if (r.roundOffPaise) addRoundOff(entries, r.roundOffPaise, ledgers)
  if (r.tdsPaise) entries.push({
    side: 'cr', role: 'tds',
    ledgerId: ledgers.tdsLedgerId, displayLabel: 'TDS',
    amountPaise: r.tdsPaise,
  })
  if (r.tcsPaise) entries.push({
    side: 'dr', role: 'tcs',
    ledgerId: ledgers.tcsLedgerId, displayLabel: 'TCS',
    amountPaise: r.tcsPaise,
  })
  entries.push(partyEntry('cr', ctx, 'supplier'))
  return entries
}

function buildReceiptEntries(ctx: BuildContext): DerivedEntry[] {
  // Money in: Dr Bank/Cash, Cr Party. Simplest two-line voucher the
  // posting engine will accept; no GST on receipt rows by convention.
  const { raw: r, totalPaise, ledgers } = ctx
  const bankLike = resolveBankOrCashLedger(r, ledgers)
  const entries: DerivedEntry[] = []
  entries.push({ side: 'dr', ...bankLike, amountPaise: totalPaise })
  entries.push(partyEntry('cr', ctx, 'customer'))
  return entries
}

function buildPaymentEntries(ctx: BuildContext): DerivedEntry[] {
  // Money out: Dr Party, Cr Bank/Cash.
  const { raw: r, totalPaise, ledgers } = ctx
  const bankLike = resolveBankOrCashLedger(r, ledgers)
  const entries: DerivedEntry[] = []
  entries.push(partyEntry('dr', ctx, 'supplier'))
  entries.push({ side: 'cr', ...bankLike, amountPaise: totalPaise })
  return entries
}

function addRoundOff(entries: DerivedEntry[], paise: number, ledgers: LedgerSnapshot) {
  // Sign rule: + lands on the credit side of the voucher (bump P&L
  // income), − on the debit side (bump P&L expense). |paise| is what
  // we book; the SIGN determines which side.
  const positive = paise > 0
  entries.push({
    side: positive ? 'cr' : 'dr',
    role: 'round_off',
    ledgerId: ledgers.roundOffLedgerId,
    displayLabel: 'Round Off',
    amountPaise: Math.abs(paise),
  })
}

function partyEntry(side: 'dr' | 'cr', ctx: BuildContext, col: 'customer' | 'supplier'): DerivedEntry {
  const fallback = col === 'customer' ? '(missing customer)' : '(missing supplier)'
  // ctx.partyName already reflects the party_ledger override when the
  // operator mapped one (see extractPartyName), so this entry always
  // points at the right ledger — snapshot match if the override already
  // exists as a party ledger, otherwise null → auto-created on commit
  // under Sundry Debtors / Creditors via the normal proposal flow.
  return {
    side,
    role: 'party',
    ledgerId: ctx.partyLedgerId,
    displayLabel: ctx.partyName || fallback,
    amountPaise: ctx.totalPaise,
  }
}

function resolveSalesLedger(r: RawRow, ledgers: LedgerSnapshot): string | null {
  if (r.salesLedgerOverride) return findByName(ledgers.salesLedgers, r.salesLedgerOverride)
  return ledgers.salesLedgerId
}

function resolvePurchaseLedger(r: RawRow, ledgers: LedgerSnapshot): string | null {
  if (r.purchaseLedgerOverride) return findByName(ledgers.purchaseLedgers, r.purchaseLedgerOverride)
  return ledgers.purchaseLedgerId
}

/** Pick the row's bank/cash ledger. Priority: bank override > cash
 *  override > first bank ledger > first cash ledger. The role and
 *  display label follow the source so a cash receipt is clearly a
 *  cash entry in the preview. */
function resolveBankOrCashLedger(r: RawRow, ledgers: LedgerSnapshot): {
  role: DerivedEntry['role']; ledgerId: string | null; displayLabel: string
} {
  if (r.bankLedgerOverride)
    return { role: 'bank', ledgerId: findByName(ledgers.bankLedgers, r.bankLedgerOverride), displayLabel: r.bankLedgerOverride }
  if (r.cashLedgerOverride)
    return { role: 'cash', ledgerId: findByName(ledgers.cashLedgers, r.cashLedgerOverride), displayLabel: r.cashLedgerOverride }
  const firstBank = ledgers.bankLedgers[0]
  if (firstBank) return { role: 'bank', ledgerId: firstBank.ledgerId, displayLabel: firstBank.name }
  const firstCash = ledgers.cashLedgers[0]
  if (firstCash) return { role: 'cash', ledgerId: firstCash.ledgerId, displayLabel: firstCash.name }
  return { role: 'bank', ledgerId: null, displayLabel: 'Bank / Cash' }
}

/** Case-insensitive, normalised lookup against a candidate list. */
function findByName(list: MatchCandidate[], name: string): string | null {
  const lower = name.trim().toLowerCase()
  for (const c of list) if (c.name.trim().toLowerCase() === lower) return c.ledgerId
  const target = normalizeParty(name)
  for (const c of list) if (normalizeParty(c.name) === target) return c.ledgerId
  return null
}

/** The sales/purchase/bank/cash overrides may name a ledger the company
 *  does not have yet — surface a flag so the operator knows the import
 *  will auto-create it on commit. */
function checkOverrides(rowNumber: number, r: RawRow, ledgers: LedgerSnapshot): RowFlag | null {
  const check = (override: string | null, list: MatchCandidate[], label: string) => {
    if (!override) return null
    if (findByName(list, override)) return null
    return `${label} "${override}"`
  }
  const missing = [
    check(r.salesLedgerOverride, ledgers.salesLedgers, 'Sales ledger'),
    check(r.purchaseLedgerOverride, ledgers.purchaseLedgers, 'Purchase ledger'),
    check(r.bankLedgerOverride, ledgers.bankLedgers, 'Bank ledger'),
    check(r.cashLedgerOverride, ledgers.cashLedgers, 'Cash ledger'),
  ].filter((v): v is string => Boolean(v))
  if (missing.length === 0) return null
  return {
    rowNumber,
    kind: 'unknown_override_ledger',
    message: `Row ${rowNumber}: ${missing.join(', ')} not found — will be created on commit.`,
  }
}

function extractPartyName(type: DerivedVoucherType, r: RawRow): string {
  // Party ledger override takes precedence: if the operator mapped a
  // column that says "route this row to <this exact ledger>", use that
  // name for the ledger lookup, the display, and the proposal. The
  // customer / supplier name becomes narration-only (not a ledger).
  if (r.partyLedgerOverride) return r.partyLedgerOverride
  // Receipts come from a customer; payments go to a supplier. Fall back
  // to the opposite column if the sheet only populated one party column.
  if (type === 'sales' || type === 'receipt') return r.customer ?? r.supplier ?? ''
  return r.supplier ?? r.customer ?? ''
}

function taxLine(side: 'dr' | 'cr', role: DerivedEntry['role'], ledgerId: string | null, label: string, amount: number): DerivedEntry {
  return { side, role, ledgerId, displayLabel: label, amountPaise: amount }
}

function isBalanced(entries: DerivedEntry[]): boolean {
  let dr = 0, cr = 0
  for (const e of entries) {
    if (e.side === 'dr') dr += e.amountPaise
    else cr += e.amountPaise
  }
  return dr === cr
}
