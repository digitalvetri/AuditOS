/**
 * BOOKKEEPING · IMPORT MAPPING SERVICE
 *
 * BOOKKEEPING-REBUILD.md §3.1 — Step 1 of the import pipeline.
 *
 * This service does only two things:
 *   1. Parse an uploaded Excel file into a sheet-picker preview (list of
 *      sheets + the first ten rows of each), so the operator can pick a
 *      tab and map columns on the wizard screen.
 *   2. CRUD the saved mapping (column letter → target field), keyed
 *      uniquely on (company, target). Next month the same file drops
 *      in and the mapping picks it up automatically.
 *
 * It does NOT derive vouchers, create ledgers, or write to the ledger.
 * That is Step 2 of the rebuild (§3.2). Keeping the two apart is
 * deliberate — a saved mapping is inert until the operator commits.
 */
import ExcelJS from 'exceljs'
import { PrismaClient, Prisma } from '@prisma/client'
import { ApiError } from '../../../lib/http.js'

/** How many rows of preview to return per sheet. */
const PREVIEW_ROWS = 10
/** How many columns to expose to the mapping UI. Wider sheets are cropped. */
const PREVIEW_MAX_COLS = 40

export type ImportTarget =
  | 'sales_register'
  | 'purchase_register'
  | 'receipt_register'
  | 'payment_register'

export const IMPORT_TARGETS: readonly ImportTarget[] = [
  'sales_register',
  'purchase_register',
  'receipt_register',
  'payment_register',
] as const

export function isImportTarget(v: unknown): v is ImportTarget {
  return typeof v === 'string' && (IMPORT_TARGETS as readonly string[]).includes(v)
}

/** The fields the wizard can map a column to. `ignore` means skip.
 *
 * Grouped by purpose:
 *   • identity     — date, voucher/invoice/bill/reference numbers
 *   • party        — customer / supplier name + GSTIN + place of supply
 *   • amounts      — taxable_value, total, discount, round_off, freight,
 *                    plus FX (currency / foreign_amount / exchange_rate)
 *   • taxes        — cgst/sgst/igst/cess (+ reverse charge flag)
 *   • tds / tcs    — withholding on the invoice (new Duties & Taxes lines)
 *   • line item    — item_name, hsn, sac, quantity, rate, unit
 *   • ledger route — override which Sales / Purchase / Party / Bank / Cash
 *                    ledger the row posts to, instead of the snapshot default.
 *                    Each override is matched by ledger name and auto-created
 *                    under the right primary group if missing, same way
 *                    party ledgers are created today. */
export const MAPPABLE_FIELDS = [
  'ignore',

  // Identity
  'date',
  'voucher_no',
  'invoice_no',
  'bill_no',
  'reference_no',
  'narration',
  'description',

  // Party
  'customer',
  'supplier',
  'gstin',
  'place_of_supply',
  'reverse_charge',

  // Amounts
  'currency',
  'foreign_amount',
  'amount_inr',
  'exchange_rate',
  'taxable_value',
  'discount',
  'freight',
  'round_off',
  'total',

  // Taxes
  'cgst',
  'sgst',
  'igst',
  'cess',
  'tds',
  'tcs',

  // Line item (stock master)
  'item_name',
  'hsn',
  'sac',
  'quantity',
  'rate',
  'unit',

  // Ledger-choice overrides (routing)
  'sales_ledger',
  'purchase_ledger',
  'party_ledger',
  'bank_ledger',
  'cash_ledger',
] as const

export type MappableField = (typeof MAPPABLE_FIELDS)[number]

export function isMappableField(v: unknown): v is MappableField {
  return typeof v === 'string' && (MAPPABLE_FIELDS as readonly string[]).includes(v)
}

export interface SheetPreview {
  name: string
  rowCount: number
  columns: string[]      // ['A', 'B', ...] up to first empty header or PREVIEW_MAX_COLS
  headerRow: string[]    // trimmed text of the detected header row
  sampleRows: string[][] // up to PREVIEW_ROWS rows AFTER the header
  /** 1-based row number the parser guessed the header is on. The wizard
   *  can display + let the operator override; on save this becomes the
   *  BookkeepingImportMapping.headerRow field. */
  headerRowIndex: number
}

export interface WorkbookPreview {
  sheets: SheetPreview[]
}

/**
 * Parse an uploaded workbook into the sheet-picker view. Returns EVERY
 * sheet — the operator sees the tab bar the same way they see it in
 * Excel and picks one to map. Empty sheets are still listed so nothing
 * disappears silently.
 */
export async function previewWorkbook(bytes: Buffer): Promise<WorkbookPreview> {
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.load(bytes as unknown as ArrayBuffer)
  } catch {
    throw new ApiError(400, 'excel_invalid', 'This file could not be read as an .xlsx workbook.')
  }
  const sheets: SheetPreview[] = []
  for (const ws of wb.worksheets) {
    sheets.push(previewSheet(ws))
  }
  if (sheets.length === 0) {
    throw new ApiError(400, 'excel_empty', 'The workbook has no sheets.')
  }
  return { sheets }
}

/** How many top rows we scan for content when deciding column count.
 *  The client's KS Sales file has "25-26" in A1 (the FY marker per
 *  BOOKKEEPING-REBUILD §1.1) with the real headers on row 2 — scanning
 *  only row 1 wrongly collapsed the UI to a single column. Five rows
 *  is enough to survive an arbitrary metadata block above the header. */
const HEADER_SCAN_ROWS = 5

function previewSheet(ws: ExcelJS.Worksheet): SheetPreview {
  // Find the width by scanning the top rows for content. Some files
  // export empty trailing columns and ws.columnCount reports those
  // too, which would drown the UI in blank pickers. Scanning multiple
  // rows also catches files whose row 1 carries an FY marker or a
  // "Company: X" label with the headers on row 2.
  const rawMaxCol = Math.min(ws.columnCount || 0, PREVIEW_MAX_COLS)
  const scanRows = Math.min(ws.rowCount, HEADER_SCAN_ROWS)
  let effectiveMaxCol = 0
  for (let c = 1; c <= rawMaxCol; c++) {
    for (let r = 1; r <= scanRows; r++) {
      const v = cellToString(ws.getRow(r).getCell(c))
      if (v !== '') { effectiveMaxCol = c; break }
    }
  }
  // Nothing at all in the top rows: keep a small default so the operator
  // can still map columns manually. Ten is enough for any bank/register.
  if (effectiveMaxCol === 0) effectiveMaxCol = Math.min(rawMaxCol, 10)

  // Pick the header row. Preference: the first row whose non-empty cell
  // count matches the effective column count best. A row where every
  // used column has content beats a row with just one label.
  let headerRowIndex = 1
  let bestNonEmpty = 0
  for (let r = 1; r <= scanRows; r++) {
    let nonEmpty = 0
    for (let c = 1; c <= effectiveMaxCol; c++) {
      if (cellToString(ws.getRow(r).getCell(c)) !== '') nonEmpty++
    }
    if (nonEmpty > bestNonEmpty) { bestNonEmpty = nonEmpty; headerRowIndex = r }
  }

  const columns: string[] = []
  const headerRow: string[] = []
  for (let c = 1; c <= effectiveMaxCol; c++) {
    columns.push(numberToColLetter(c))
    headerRow.push(cellToString(ws.getRow(headerRowIndex).getCell(c)))
  }
  const sampleRows: string[][] = []
  const dataRows = Math.min(ws.rowCount, headerRowIndex + PREVIEW_ROWS)
  for (let r = headerRowIndex + 1; r <= dataRows; r++) {
    const row = ws.getRow(r)
    const vals: string[] = []
    for (let c = 1; c <= effectiveMaxCol; c++) {
      vals.push(cellToString(row.getCell(c)))
    }
    sampleRows.push(vals)
  }
  return {
    name: ws.name,
    // rowCount is data rows, so exclude everything up to and including the header.
    rowCount: Math.max(0, ws.rowCount - headerRowIndex),
    columns,
    headerRow,
    sampleRows,
    headerRowIndex,
  }
}

/**
 * Read an Excel cell as a trimmed string the mapping/deriver can work
 * with. Falls back to `.text` for anything but dates.
 *
 * The Date branch exists because ExcelJS renders a date-serial cell via
 * `.text` as the JS Date `toString()` format ("Sat May 30 2026 05:30:00
 * GMT+0530") whenever the cell has no explicit number format mask on it.
 * The deriver's date parser only recognises ISO or DMY strings, so those
 * rows used to bomb out with "Cannot parse date". Formatting the typed
 * Date value as YYYY-MM-DD here makes the mapping tolerant of mixed
 * files where some date cells have a mask ("1.04.2026") and others don't.
 *
 * UTC getters are correct: Excel stores dates in a TZ-less serial number
 * and ExcelJS materialises them at UTC midnight. Local getters would
 * shift by a day for operators east of GMT.
 */
export function cellToString(cell: ExcelJS.Cell): string {
  const v = cell.value
  if (v instanceof Date) {
    const y = v.getUTCFullYear()
    const m = String(v.getUTCMonth() + 1).padStart(2, '0')
    const d = String(v.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return String(cell.text ?? '').trim()
}

/** Excel column letters: 1→A, 27→AA, 703→AAA, … */
export function numberToColLetter(n: number): string {
  let s = ''
  let x = n
  while (x > 0) {
    const r = (x - 1) % 26
    s = String.fromCharCode(65 + r) + s
    x = Math.floor((x - 1) / 26)
  }
  return s
}

export function colLetterToIndex(letter: string): number {
  const s = (letter ?? '').toUpperCase().trim()
  if (!/^[A-Z]+$/.test(s)) return 0
  let n = 0
  for (const ch of s) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

// ---------------------------------------------------------------------------
// Mapping CRUD
// ---------------------------------------------------------------------------

export interface SaveMappingInput {
  sheetName: string
  target: ImportTarget
  headerRow: number
  columnMap: Record<string, MappableField>
  dateFormat: string
  currencyAliases: Record<string, string>
}

/**
 * Validate a mapping before it hits the DB. The wizard's own dropdowns
 * are safe by construction, but a hand-crafted request could still send
 * nonsense — reject it here so a saved mapping is always parseable.
 */
export function validateMappingInput(input: SaveMappingInput): void {
  if (!input.sheetName || !input.sheetName.trim()) {
    throw new ApiError(400, 'sheet_name_required', 'Pick a sheet before saving.')
  }
  if (!isImportTarget(input.target)) {
    throw new ApiError(400, 'target_invalid', `Target must be one of: ${IMPORT_TARGETS.join(', ')}.`)
  }
  if (!Number.isInteger(input.headerRow) || input.headerRow < 1) {
    throw new ApiError(400, 'header_row_invalid', 'Header row must be a positive integer (usually 1).')
  }
  for (const [col, field] of Object.entries(input.columnMap)) {
    if (!/^[A-Z]+$/.test(col)) {
      throw new ApiError(400, 'column_key_invalid', `"${col}" is not a valid Excel column letter.`)
    }
    if (!isMappableField(field)) {
      throw new ApiError(400, 'field_invalid', `"${field}" is not a mappable field.`)
    }
  }
  const dateCols = Object.entries(input.columnMap).filter(([, f]) => f === 'date').length
  if (dateCols !== 1) {
    throw new ApiError(400, 'date_column_required', 'Exactly one column must be mapped to Date.')
  }
  // The invariant that makes multi-currency workable — at minimum we need
  // an INR amount so the ledger can post. Foreign + rate are optional
  // because a pure-INR register does not carry them.
  const hasInr = Object.values(input.columnMap).includes('amount_inr')
  const hasTotal = Object.values(input.columnMap).includes('total')
  if (!hasInr && !hasTotal) {
    throw new ApiError(400, 'amount_column_required',
      'Map one column to Amount (INR) or Total so the ledger has something to post.')
  }
}

export async function saveMapping(
  prisma: PrismaClient,
  companyId: string,
  input: SaveMappingInput,
  userId: string | null,
): Promise<Prisma.BookkeepingImportMappingGetPayload<Record<string, never>>> {
  validateMappingInput(input)

  // Look at BOTH active and soft-deleted rows. A soft-deleted mapping for
  // the same (company, target) is revived rather than letting a brand-new
  // row try to insert and collide with the unique index.
  const existing = await prisma.bookkeepingImportMapping.findUnique({
    where: { tallyCompanyId_target: { tallyCompanyId: companyId, target: input.target } },
  })

  const data = {
    tallyCompanyId: companyId,
    sheetName: input.sheetName.trim(),
    target: input.target,
    headerRow: input.headerRow,
    columnMapJson: input.columnMap as Prisma.InputJsonValue,
    dateFormat: input.dateFormat,
    currencyAliasesJson: input.currencyAliases as Prisma.InputJsonValue,
  }

  if (existing) {
    return prisma.bookkeepingImportMapping.update({
      where: { id: existing.id },
      data: {
        ...data,
        version: existing.version + 1,
        updatedByUserId: userId,
        // Revive if this was previously soft-deleted.
        deletedAt: null,
      },
    })
  }
  return prisma.bookkeepingImportMapping.create({
    data: { ...data, createdByUserId: userId, updatedByUserId: userId },
  })
}

export async function listMappings(prisma: PrismaClient, companyId: string) {
  return prisma.bookkeepingImportMapping.findMany({
    where: { tallyCompanyId: companyId, deletedAt: null },
    orderBy: [{ target: 'asc' }],
  })
}

export async function getMapping(
  prisma: PrismaClient,
  companyId: string,
  target: ImportTarget,
) {
  // findFirst rather than findUnique because the active-only filter cannot
  // be expressed through the compound unique index.
  return prisma.bookkeepingImportMapping.findFirst({
    where: { tallyCompanyId: companyId, target, deletedAt: null },
  })
}

/**
 * Soft delete a saved mapping. Used when the operator realises they
 * saved a bad column map against the wrong target (e.g. a Purchase map
 * saved under `sales_register`) and wants to start over.
 *
 * Soft rather than hard because BookkeepingImportRun.mappingId FKs here
 * and the audit trail must survive the delete. Re-saving the same
 * (company, target) revives the row — see saveMapping.
 *
 * Returns the row's identifying fields for the audit record, or null if
 * nothing matched (already soft-deleted, wrong company, bad id).
 */
export async function deleteMapping(
  prisma: PrismaClient,
  companyId: string,
  mappingId: string,
) {
  const row = await prisma.bookkeepingImportMapping.findFirst({
    where: { id: mappingId, tallyCompanyId: companyId, deletedAt: null },
    select: { id: true, target: true, sheetName: true, version: true },
  })
  if (!row) return null
  await prisma.bookkeepingImportMapping.update({
    where: { id: mappingId },
    data: { deletedAt: new Date() },
  })
  return row
}
