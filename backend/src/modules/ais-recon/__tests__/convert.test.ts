/**
 * Convert unit tests — gates the parts of convert.ts that do not need a real
 * AIS PDF: the column-index matcher and the Excel builder. The PDF-to-text
 * extractor is PDFService's responsibility and already covered by its own
 * tests.
 */
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { CATEGORIES, buildExcel, columnIndex, type CategoryBlock } from '../convert.js'

describe('CATEGORIES vocabulary', () => {
  it('names the five PR-1 categories', () => {
    expect(CATEGORIES.map((c) => c.key).sort()).toEqual(['dividend', 'gstr3b', 'interest', 'tcs', 'tds'])
  })

  it('each category has at least one header pattern and at least two columns', () => {
    for (const c of CATEGORIES) {
      expect(c.headers.length, c.key).toBeGreaterThan(0)
      expect(c.columns.length, c.key).toBeGreaterThanOrEqual(2)
      // sheet name must fit the Excel 31-char limit
      expect(c.sheet.length, c.key).toBeLessThanOrEqual(31)
    }
  })
})

describe('columnIndex', () => {
  it('matches the standard AIS TDS headers to fields', () => {
    const header = ['Name of Deductor', 'TAN of Deductor', 'Section', 'Transaction Date', 'Amount Paid/Credited', 'TDS Amount']
    const idx = columnIndex(header, ['deductor', 'tan', 'section', 'date', 'amount', 'tds'])
    expect(idx.deductor).toBe(0)
    expect(idx.tan).toBe(1)
    expect(idx.section).toBe(2)
    expect(idx.date).toBe(3)
    expect(idx.amount).toBe(4)
    expect(idx.tds).toBe(5)
  })

  it('is loose about casing, punctuation and whitespace', () => {
    const idx = columnIndex(['deductor  name', 'tan-of-deductor'], ['deductor', 'tan'])
    expect(idx.deductor).toBe(0)
    expect(idx.tan).toBe(1)
  })

  it('an unknown field is simply left undefined, not forced to column 0', () => {
    const idx = columnIndex(['Deductor', 'TAN'], ['deductor', 'tan', 'nonexistent'])
    expect(idx.nonexistent).toBeUndefined()
    expect(idx.deductor).toBe(0)
  })

  it('does not misassign section 1 as "section" (the `section1` alias is intentional in the 26AS parser, not here)', () => {
    const idx = columnIndex(['Section 1 of 2'], ['section'])
    // Compact form is "section1of2" — not an exact alias for section — so no match.
    expect(idx.section).toBeUndefined()
  })
})

describe('buildExcel', () => {
  const taxpayer = { pan: 'COPZT1234A', name: 'Test Taxpayer', assessmentYear: '2026-27' }

  it('produces a Summary sheet with the taxpayer header even when no categories matched', async () => {
    const { bytes, perSheet } = await buildExcel([], taxpayer)
    expect(perSheet).toHaveLength(0)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(bytes as unknown as ArrayBuffer)
    const summary = wb.getWorksheet('Summary')
    expect(summary).toBeDefined()
    const panRow = summary!.getRow(2).values as unknown as unknown[]
    expect(panRow.join(' ')).toContain('COPZT1234A')
  })

  it('writes one sheet per CategoryBlock with its header row and skips blank rows', async () => {
    const tdsCat = CATEGORIES.find((c) => c.key === 'tds')!
    const block: CategoryBlock = {
      category: tdsCat,
      pageStart: 2,
      pageEnd: 2,
      table: [
        ['Deductor', 'TAN', 'Section', 'Date', 'Amount Paid/Credited', 'TDS'],
        ['ACME Pvt Ltd', 'DELA12345B', '194J', '15/06/2026', '1,00,000', '10,000'],
        ['', '', '', '', '', ''], // blank — should be skipped
        ['Beta Corp', 'MUMB55555X', '194C', '20/07/2026', '50,000', '1,000'],
      ],
    }
    const { bytes, perSheet } = await buildExcel([block], taxpayer)
    expect(perSheet).toEqual([{ key: 'tds', sheet: 'TDS', rows: 2 }])

    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(bytes as unknown as ArrayBuffer)
    const sheet = wb.getWorksheet('TDS')
    expect(sheet).toBeDefined()
    // Row 1 is the header; the two non-blank rows come after.
    expect(sheet!.rowCount).toBe(3)
    const first = sheet!.getRow(2).values as unknown as unknown[]
    // ExcelJS 1-indexes row.values; index 1 is the first column.
    expect(String(first[1])).toBe('ACME Pvt Ltd')
    expect(String(first[2])).toBe('DELA12345B')
    expect(String(first[6])).toBe('10,000')
  })

  it('a category whose table has no matching columns still emits a (near-empty) sheet rather than crashing', async () => {
    const interestCat = CATEGORIES.find((c) => c.key === 'interest')!
    const block: CategoryBlock = {
      category: interestCat,
      pageStart: 1,
      pageEnd: 1,
      // Header row names none of our aliased fields.
      table: [
        ['Mystery Col A', 'Mystery Col B'],
        ['cell 1', 'cell 2'],
      ],
    }
    const { perSheet } = await buildExcel([block], taxpayer)
    expect(perSheet).toEqual([{ key: 'interest', sheet: 'Interest', rows: 1 }])
  })
})
