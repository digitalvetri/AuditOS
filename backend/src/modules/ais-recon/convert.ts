/**
 * AIS PDF → Excel (PR 1).
 *
 * The AIS PDF the income-tax portal issues is a sectioned document — Part A
 * is the taxpayer header, Part B carries one block per "information
 * category" (TDS, TCS, interest income, dividend, sale of securities,
 * GSTR-3B turnover …). This module reads the PDF text, groups it into
 * sections by header vocabulary, and emits an Excel workbook with one
 * sheet per category plus a Summary sheet.
 *
 * Intentionally NOT in this iteration (see the sidebar "AIS reconciliation"
 * item): persistence, matching against the books, and the eight-dozen
 * long-tail categories. The matcher and the storage layer land in PR 2
 * once the firm has given us at least one real AIS PDF to tune the parser
 * against. Until then, Interest / Dividend / TDS / TCS / GSTR-3B turnover
 * cover ~80% of what reconciles, which is what this converter targets.
 *
 * Buffers in, Buffers out. No Express, no Prisma, no file system.
 */
import ExcelJS from 'exceljs'
import { PDFService, type PageText, type TextLine } from '../tools/services/tools/PDFService.js'
import { ToolError } from '../tools/services/errors.js'

/**
 * The categories the converter looks for, in portal order. Each carries a
 * list of header strings as they appear verbatim on the AIS PDF (case
 * insensitive, whitespace collapsed). The first match wins so a short
 * phrase ("Dividend") is listed AFTER the longer ones it overlaps with.
 *
 * The `columns` are the labels the Excel sheet will emit; the parser picks
 * them off the detected table by header match, with aliases listed in
 * COLUMN_ALIASES. Columns not present in a particular AIS block simply
 * come through empty.
 */
export interface Category {
  key: string
  sheet: string
  headers: string[]
  columns: { field: string; label: string }[]
}

export const CATEGORIES: readonly Category[] = [
  {
    key: 'tds',
    sheet: 'TDS',
    headers: [
      'tax deducted at source (tds)',
      'tds',
      'tax deducted at source',
    ],
    columns: [
      { field: 'deductor', label: 'Deductor' },
      { field: 'tan', label: 'TAN' },
      { field: 'section', label: 'Section' },
      { field: 'date', label: 'Date' },
      { field: 'amount', label: 'Amount paid/credited' },
      { field: 'tds', label: 'TDS' },
    ],
  },
  {
    key: 'tcs',
    sheet: 'TCS',
    headers: [
      'tax collected at source (tcs)',
      'tcs',
      'tax collected at source',
    ],
    columns: [
      { field: 'collector', label: 'Collector' },
      { field: 'tan', label: 'TAN' },
      { field: 'section', label: 'Section' },
      { field: 'date', label: 'Date' },
      { field: 'amount', label: 'Amount received' },
      { field: 'tcs', label: 'TCS' },
    ],
  },
  {
    key: 'interest',
    sheet: 'Interest',
    headers: [
      'interest from savings bank',
      'interest from deposit',
      'interest from others',
      'interest income',
      'interest',
    ],
    columns: [
      { field: 'payer', label: 'Payer' },
      { field: 'pan', label: 'PAN' },
      { field: 'date', label: 'Date' },
      { field: 'amount', label: 'Interest amount' },
    ],
  },
  {
    key: 'dividend',
    sheet: 'Dividend',
    headers: [
      'dividend income',
      'dividend from mutual fund',
      'dividend',
    ],
    columns: [
      { field: 'payer', label: 'Payer' },
      { field: 'pan', label: 'PAN' },
      { field: 'date', label: 'Date' },
      { field: 'amount', label: 'Dividend amount' },
    ],
  },
  {
    key: 'gstr3b',
    sheet: 'GSTR-3B turnover',
    headers: [
      'gstr-3b',
      'gst turnover',
      'turnover as per gstr-3b',
      'business receipts',
    ],
    columns: [
      { field: 'period', label: 'Period' },
      { field: 'gstin', label: 'GSTIN' },
      { field: 'turnover', label: 'Turnover' },
      { field: 'tax', label: 'Tax' },
    ],
  },
] as const

/** Loose alias list used when matching table column headers → our fields. */
const COLUMN_ALIASES: Record<string, string[]> = {
  deductor: ['deductor', 'deductor name', 'name of deductor', 'name of the deductor'],
  collector: ['collector', 'collector name', 'name of collector'],
  payer: ['payer', 'payer name', 'name of payer', 'name of the payer', 'name'],
  tan: ['tan', 'tan of deductor', 'tan of collector'],
  pan: ['pan', 'pan of payer'],
  section: ['section', 'section code'],
  date: ['date', 'transaction date', 'date of credit', 'date of payment', 'payment date'],
  amount: ['amount', 'amount paid', 'amount credited', 'amount paid/credited', 'gross amount', 'gross', 'credit'],
  tds: ['tds', 'tds amount', 'tax deducted'],
  tcs: ['tcs', 'tcs amount', 'tax collected'],
  period: ['period', 'return period', 'tax period'],
  gstin: ['gstin', 'gst identification number'],
  turnover: ['turnover', 'taxable turnover', 'total turnover'],
  tax: ['tax', 'total tax', 'tax paid'],
}

export interface CategoryBlock {
  category: Category
  pageStart: number
  pageEnd: number
  table: string[][] // table rows as string cells; first row is a header the parser recognised
}

export interface ConvertResult {
  bytes: Buffer
  categories: { key: string; sheet: string; rows: number }[]
  taxpayer: { pan: string | null; name: string | null; assessmentYear: string | null }
  skipped: { page: number; reason: string }[]
}

const normalise = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
const compactKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/** PAN capture (COPZT1234A). Loose enough for the taxpayer block header. */
const PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/
/** 'A.Y. 2026-27' / 'Assessment Year 2026-27'. End year is stored as a number elsewhere. */
const AY_RE = /assessment year\s+([0-9]{4})-([0-9]{2})/i

/**
 * Pull the first PAN, taxpayer name and assessment year from the first page
 * header. All fields are best-effort — a missing field just comes back null.
 */
function readTaxpayer(pages: PageText[]): ConvertResult['taxpayer'] {
  const header = pages.slice(0, 2).flatMap((p) => p.lines).flatMap((l) => l.cells.map((c) => c.text)).join(' ')
  const pan = header.match(PAN_RE)?.[0] ?? null
  const ay = header.match(AY_RE)
  const nameLine = pages[0]?.lines.find((l) => /name of (the )?taxpayer/i.test(l.cells.map((c) => c.text).join(' ')))
  const name = nameLine
    ? nameLine.cells.map((c) => c.text).join(' ').replace(/.*name of (the )?taxpayer\s*:?/i, '').trim() || null
    : null
  return { pan, name, assessmentYear: ay ? `${ay[1]}-${ay[2]}` : null }
}

/**
 * For each category, find a line that matches one of its headers and
 * harvest the next detected table on the same or later page. Returns one
 * block per category found (at most one — AIS lists each category once).
 */
export function findCategoryBlocks(pages: PageText[]): { blocks: CategoryBlock[]; skipped: ConvertResult['skipped'] } {
  const blocks: CategoryBlock[] = []
  const skipped: ConvertResult['skipped'] = []
  const seen = new Set<string>()

  for (const page of pages) {
    for (let i = 0; i < page.lines.length; i++) {
      const lineText = normalise(page.lines[i].cells.map((c) => c.text).join(' '))
      const cat = CATEGORIES.find((c) => !seen.has(c.key) && c.headers.some((h) => lineText.includes(h)))
      if (!cat) continue
      seen.add(cat.key)
      const table = firstTableAt(pages, page.page, i, cat)
      if (!table || table.length < 2) {
        skipped.push({ page: page.page, reason: `${cat.sheet}: section found but no table rows read` })
        continue
      }
      blocks.push({ category: cat, pageStart: page.page, pageEnd: page.page, table })
    }
  }
  return { blocks, skipped }
}

/**
 * The first table detected on or after `(fromPage, fromLine)`. We scan the
 * current page first, then subsequent pages, up to a sensible lookahead so
 * a header close to the page bottom still picks up the table that spills
 * onto the next page.
 */
function firstTableAt(pages: PageText[], fromPage: number, _fromLine: number, _cat: Category): string[][] | null {
  const LOOKAHEAD = 3
  for (let p = fromPage; p <= Math.min(pages.length, fromPage + LOOKAHEAD); p++) {
    const page = pages[p - 1]
    if (!page) continue
    const tables = PDFService.detectTables(page)
    if (tables.length) return tables[0]
  }
  return null
}

/**
 * Pick the table columns that map to our known fields. A header's compact
 * form (letters + digits only) is matched against the alias list for each
 * field; the first header matching a field wins.
 */
export function columnIndex(headerRow: string[], fields: string[]): Record<string, number> {
  const idx: Record<string, number> = {}
  headerRow.forEach((h, i) => {
    const k = compactKey(h)
    for (const field of fields) {
      if (idx[field] !== undefined) continue
      const aliases = COLUMN_ALIASES[field] ?? []
      if (aliases.some((a) => compactKey(a) === k)) idx[field] = i
    }
  })
  return idx
}

/** Returns a workbook + per-sheet row counts. */
export async function buildExcel(blocks: CategoryBlock[], taxpayer: ConvertResult['taxpayer']): Promise<{ bytes: Buffer; perSheet: { key: string; sheet: string; rows: number }[] }> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'Audit OS · AIS reconciliation'
  wb.created = new Date()

  const summary = wb.addWorksheet('Summary', { properties: { tabColor: { argb: 'FF6941D9' } } })
  // Positional rows: keyless columns + object-keyed addRow leaves the row
  // empty under ExcelJS, so every row goes in as an array.
  summary.columns = [{ header: 'Field', width: 22 }, { header: 'Value', width: 48 }]
  summary.addRow(['PAN', taxpayer.pan ?? ''])
  summary.addRow(['Taxpayer', taxpayer.name ?? ''])
  summary.addRow(['Assessment year', taxpayer.assessmentYear ?? ''])
  summary.addRow(['Generated at (UTC)', new Date().toISOString()])
  summary.addRow([])

  const perSheet: { key: string; sheet: string; rows: number }[] = []
  for (const block of blocks) {
    const ws = wb.addWorksheet(block.category.sheet.slice(0, 31))
    ws.columns = block.category.columns.map((c) => ({ header: c.label, key: c.field, width: Math.max(12, c.label.length + 2) }))
    const fields = block.category.columns.map((c) => c.field)
    const idx = columnIndex(block.table[0], fields)
    let rowsWritten = 0
    for (let r = 1; r < block.table.length; r++) {
      const row = block.table[r]
      if (row.every((c) => !c || !c.trim())) continue
      const record: Record<string, string> = {}
      for (const field of fields) {
        const ci = idx[field]
        record[field] = ci === undefined ? '' : (row[ci] ?? '').trim()
      }
      ws.addRow(record)
      rowsWritten++
    }
    ws.getRow(1).font = { bold: true }
    perSheet.push({ key: block.category.key, sheet: block.category.sheet, rows: rowsWritten })
  }

  // The Summary sheet lists what we actually filled, in order.
  if (perSheet.length) {
    summary.addRow(['Sections found', perSheet.map((s) => `${s.sheet} (${s.rows})`).join(' · ')])
  } else {
    summary.addRow(['Sections found', 'none — this PDF did not match any known AIS section header.'])
  }
  summary.getRow(1).font = { bold: true }

  const ab = await wb.xlsx.writeBuffer()
  return { bytes: Buffer.from(ab as ArrayBuffer), perSheet }
}

/**
 * The one entry point the route calls.
 *
 * Throws a `ToolError('unreadable')` (or `('encrypted')`) when the PDF
 * cannot be read at all — the route maps those to a 422 for the caller.
 * A PDF that reads but matches no known section still succeeds: the
 * Excel comes back with a Summary that says so and no category sheets.
 */
export async function convertAisPdfToExcel(bytes: Buffer): Promise<ConvertResult> {
  const pages = await PDFService.extractText(bytes)
  if (!PDFService.hasTextLayer(pages)) {
    throw new ToolError('no_text_layer', 'This AIS PDF has no selectable text — it is likely a scanned copy. OCR it first, or re-download from the income-tax portal.')
  }
  const taxpayer = readTaxpayer(pages)
  const { blocks, skipped } = findCategoryBlocks(pages)
  const { bytes: excelBytes, perSheet } = await buildExcel(blocks, taxpayer)
  return { bytes: excelBytes, categories: perSheet, taxpayer, skipped }
}
// Kept for callers who import a specific line reference.
export type { TextLine }
