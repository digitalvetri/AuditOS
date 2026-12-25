/**
 * Bookkeeping · Import — column-mapping wizard (BOOKKEEPING-REBUILD §3.1).
 *
 * Step 1 of the rebuild: upload a client's Excel, pick the sheet, map the
 * columns, save the mapping. Preview / commit / voucher derivation live
 * in later steps and this page hands them nothing yet — it only writes
 * a mapping row so the second-month import is one click.
 *
 * The screen intentionally mirrors the doc's wireframe (§3.1). Sheet
 * dropdown at the top, column-mapping table below with sample values
 * inline. No fancy affordances until we have a real import committing.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import {
  bookkeepingAccountingApi,
  IMPORT_TARGETS,
  MAPPABLE_FIELDS,
  MAPPABLE_FIELD_LABEL,
  type ClassifiedBatch,
  type CommitImportResult,
  type ImportMapping,
  type ImportTarget,
  type MappableField,
  type SheetPreview,
  type WorkbookPreview,
} from '@/modules/tools/audit-automation/bookkeeping';

const TARGET_LABEL: Record<ImportTarget, string> = {
  sales_register: 'Sales register',
  purchase_register: 'Purchase register',
  receipt_register: 'Receipt register',
  payment_register: 'Payment register',
};

// ════════════════════════════════════════════════════════════════════
// Header → field auto-mapper.
//
// Mapping fifteen columns by hand is tedious and most clients name their
// headers the same way: "DATE", "BILL DATE", "INVOICE NO", "CGST",
// "TAXABLE VALUE", "TOTAL", … The matcher normalises each header
// (lowercase, strip punctuation, collapse whitespace) and picks the
// first field whose pattern matches.
//
// Target-aware: on a sales register, a bare "NAME" / "PARTY" is a
// Customer; on a purchase register, a Supplier. Receipt rows come from
// customers, payment rows go to suppliers.
//
// Unknown headers (company-specific columns like "Done by", "Stage",
// "Export", "Charges") stay `ignore` by design — the operator can
// still override per column.
// ════════════════════════════════════════════════════════════════════

/** Case-insensitive, punctuation-insensitive header comparison.
 *  Canonicalises "Invoice No.", "INVOICE NO", "invoice-no" to
 *  "invoice no" so one pattern catches all three. */
function normalizeHeader(raw: string): string {
  return raw.toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface HeaderRule {
  field: MappableField;
  /** Regex that matches the NORMALISED header. Patterns run in order; the
   *  first match wins, so put specific rules before generic ones (e.g.
   *  "bill date" before "bill no", "foreign amount" before "amount"). */
  pattern: RegExp;
  /** When set, this rule only fires for the listed register targets.
   *  Omit to apply to every target. */
  onlyFor?: ImportTarget[];
}

const HEADER_RULES: HeaderRule[] = [
  // Identity
  { field: 'date', pattern: /\b(bill|invoice|voucher|txn|transaction|entry|posting)?\s*date\b/ },
  { field: 'voucher_no', pattern: /\bvoucher\s*(no|number|#)?\b/ },
  { field: 'invoice_no', pattern: /\binvoice\s*(no|number|#)?\b/ },
  { field: 'bill_no', pattern: /\bbill\s*(no|number|#)?\b/ },
  { field: 'reference_no', pattern: /\b(ref(erence)?|po|order|docket)\s*(no|number|#)?\b/ },
  { field: 'narration', pattern: /\b(narration|remarks?|notes?)\b/ },
  { field: 'description', pattern: /\b(description|particulars|project\s*name)\b/ },

  // Party
  { field: 'customer', pattern: /\b(customer|client|party\s*name|name|buyer|consignee)\b/,
    onlyFor: ['sales_register', 'receipt_register'] },
  { field: 'supplier', pattern: /\b(supplier|vendor|party\s*name|name|seller)\b/,
    onlyFor: ['purchase_register', 'payment_register'] },
  { field: 'gstin', pattern: /\b(gstin|gst\s*(no|number))\b/ },
  { field: 'place_of_supply', pattern: /\b(place\s*of\s*supply|pos|state\s*code)\b/ },
  { field: 'reverse_charge', pattern: /\b(reverse\s*charge|rcm)\b/ },

  // Amounts
  { field: 'currency', pattern: /\b(currency|curr|ccy)\b/ },
  { field: 'foreign_amount', pattern: /\b(foreign\s*(amount|amt)?|fcy(\s*amt)?)\b/ },
  { field: 'exchange_rate', pattern: /\b(exchange\s*rate|fx\s*rate|conversion\s*rate)\b/ },
  { field: 'amount_inr', pattern: /\b(amount\s*inr|amt\s*inr|inr\s*amount|inr\s*value)\b/ },
  { field: 'taxable_value', pattern: /\b(taxable\s*(value|amt|amount)?|basic|net\s*(value|amt|amount)?)\b/ },
  { field: 'discount', pattern: /\b(disc(ount)?)\b/ },
  { field: 'freight', pattern: /\b(freight|shipping|transport|packing|handling|other\s*charges?)\b/ },
  { field: 'round_off', pattern: /\b(round\s*off|roundoff)\b/ },
  { field: 'total', pattern: /\b(total|grand\s*total|invoice\s*total|net\s*total|bill\s*total|amt|amount)\b/ },

  // Taxes
  { field: 'cgst', pattern: /\bc\s*gst\b/ },
  { field: 'sgst', pattern: /\b(s|u(tgs?t)?)\s*gst\b/ },
  { field: 'igst', pattern: /\bi\s*gst\b/ },
  { field: 'cess', pattern: /\bcess\b/ },
  { field: 'tds', pattern: /\btds\b/ },
  { field: 'tcs', pattern: /\btcs\b/ },

  // Line item
  { field: 'item_name', pattern: /\b(item(\s*name)?|product|description\s*of\s*goods)\b/ },
  { field: 'hsn', pattern: /\bhsn(\s*code)?\b/ },
  { field: 'sac', pattern: /\bsac(\s*code)?\b/ },
  { field: 'quantity', pattern: /\b(qty|quantity|units?)\b/ },
  { field: 'rate', pattern: /\b(rate|unit\s*price|price)\b/ },
  { field: 'unit', pattern: /\b(unit|uom|uqc)\b/ },

  // Ledger routing
  { field: 'sales_ledger', pattern: /\b(sales\s*ledger|sales\s*account)\b/ },
  { field: 'purchase_ledger', pattern: /\b(purchase\s*ledger|purchase\s*account)\b/ },
  { field: 'party_ledger', pattern: /\b(party\s*ledger|ledger\s*(name)?)\b/ },
  { field: 'bank_ledger', pattern: /\b(bank\s*(ledger|account)|bank)\b/ },
  { field: 'cash_ledger', pattern: /\bcash\s*(ledger|account|in\s*hand)?\b/ },
];

/** Pick the best field for one Excel header, given the target register.
 *  Returns null when no rule matches. Returns the first successful
 *  match, so HEADER_RULES order is the tiebreaker. */
function guessFieldFromHeader(header: string, target: ImportTarget): MappableField | null {
  const n = normalizeHeader(header);
  if (!n) return null;
  for (const rule of HEADER_RULES) {
    if (rule.onlyFor && !rule.onlyFor.includes(target)) continue;
    if (rule.pattern.test(n)) return rule.field;
  }
  return null;
}

/** Produce an auto-mapping for every column in the sheet. Headers that
 *  match multiple fields take whichever rule sits earlier in
 *  HEADER_RULES; headers that match no rule are dropped (left as
 *  `ignore` by the caller). */
function autoMapColumns(
  columns: string[],
  headerRow: string[],
  target: ImportTarget,
): Record<string, MappableField> {
  const out: Record<string, MappableField> = {};
  // Track which fields have already been claimed so two columns with the
  // same shape ("Currency Vaue" × 2, or "Amount" × 2) don't collide — a
  // duplicate map produces a server 400 anyway. First column wins.
  const claimed = new Set<MappableField>();
  for (let i = 0; i < columns.length; i++) {
    const field = guessFieldFromHeader(headerRow[i] ?? '', target);
    if (!field || field === 'ignore') continue;
    if (claimed.has(field)) continue;
    out[columns[i]] = field;
    claimed.add(field);
  }
  return out;
}

export function BookkeepingImportPage() {
  const { companyId = '' } = useParams();
  const qc = useQueryClient();

  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<WorkbookPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<ImportTarget>('sales_register');
  const [sheetName, setSheetName] = useState<string>('');
  const [columnMap, setColumnMap] = useState<Record<string, MappableField>>({});
  const [dateFormat, setDateFormat] = useState<string>('DD/MM/YYYY');
  const [saved, setSaved] = useState<string | null>(null);
  const [derived, setDerived] = useState<ClassifiedBatch | null>(null);
  const [commitResult, setCommitResult] = useState<CommitImportResult | null>(null);

  const mappingsQ = useQuery({
    queryKey: ['bk.import.mappings', companyId],
    queryFn: () => bookkeepingAccountingApi.listImportMappings(companyId),
    enabled: Boolean(companyId),
  });

  const previewMut = useMutation({
    mutationFn: (f: File) => bookkeepingAccountingApi.previewWorkbook(companyId, f),
    onSuccess: (data) => {
      setPreview(data);
      setError(null);
      const first = data.sheets[0];
      if (first) {
        setSheetName(first.name);
        setColumnMap({}); // clean slate; the operator maps per sheet
      }
    },
    onError: (e: Error) => setError(e.message),
  });

  const saveMut = useMutation({
    mutationFn: () =>
      bookkeepingAccountingApi.saveImportMapping(companyId, {
        sheet_name: sheetName,
        target,
        // Use the header row the backend detected. Files with an FY
        // marker (like "25-26") in A1 have the real header on row 2 —
        // hard-coding 1 here made the derive path start at row 2, so
        // the headers themselves got treated as data.
        header_row: activeSheet?.headerRowIndex ?? 1,
        column_map: columnMap,
        date_format: dateFormat,
        currency_aliases: {}, // populated by Step 2's alias flow
      }),
    onSuccess: (m) => {
      setSaved(`Saved ${TARGET_LABEL[m.target]} mapping (version ${m.version}).`);
      setError(null);
      void qc.invalidateQueries({ queryKey: ['bk.import.mappings', companyId] });
    },
    onError: (e: Error) => {
      setSaved(null);
      setError(e.message);
    },
  });

  const deriveMut = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('Upload the file first.');
      return bookkeepingAccountingApi.deriveImportVouchers(companyId, target, file);
    },
    onSuccess: (b) => {
      setDerived(b);
      setCommitResult(null);
      setError(null);
    },
    onError: (e: Error) => {
      setDerived(null);
      setError(e.message);
    },
  });

  const commitMut = useMutation({
    mutationFn: () => {
      if (!derived) throw new Error('Preview the file before committing.');
      return bookkeepingAccountingApi.commitImportBatch(companyId, {
        target,
        file_name: derived._import.fileName,
        file_sha256: derived._import.fileSha256,
        mapping_id: derived._import.mappingId,
        mapping_version: derived._import.mappingVersion,
        // MVP: every proposal defaults to "create" and every CHANGED
        // row to "skip". Explicit operator overrides land with §3.5.
        party_decisions: [],
        changed_row_decisions: [],
        batch: derived,
      });
    },
    onSuccess: (r) => {
      setCommitResult(r);
      setError(null);
    },
    onError: (e: Error) => {
      setCommitResult(null);
      setError(e.message);
    },
  });

  const activeSheet: SheetPreview | undefined = useMemo(
    () => preview?.sheets.find((s) => s.name === sheetName),
    [preview, sheetName],
  );

  const mappedFieldCount = useMemo(
    () => Object.values(columnMap).filter((f) => f !== 'ignore').length,
    [columnMap],
  );

  function updateColumn(letter: string, field: MappableField) {
    setColumnMap((prev) => {
      const next = { ...prev };
      if (field === 'ignore') delete next[letter];
      else next[letter] = field;
      return next;
    });
  }

  /** Re-run the header heuristic over every column, overwriting the
   *  current mapping. Called when the operator picks the Auto-map button
   *  and once implicitly on first sheet pick (see effect below). */
  function runAutoMap() {
    if (!activeSheet) return;
    setColumnMap(autoMapColumns(activeSheet.columns, activeSheet.headerRow, target));
  }

  // Fire once the sheet has been picked AND the operator hasn't manually
  // mapped anything yet. Mapping fires before the operator looks at the
  // table so the common case ("DATE / INVOICE NO / CGST / SGST / IGST /
  // TOTAL" → themselves) requires zero clicks. Changing the target
  // re-runs because customer vs supplier choice depends on target.
  useEffect(() => {
    if (!activeSheet) return;
    if (Object.keys(columnMap).length > 0) return;
    setColumnMap(autoMapColumns(activeSheet.columns, activeSheet.headerRow, target));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSheet, target]);

  return (
    <div className="max-w-[1000px] space-y-4">
      <div>
        <h2 className="text-16 font-semibold text-neutral-900">Excel import</h2>
        <p className="text-13 text-neutral-500 mt-1">
          Upload the client's flat register — Sales or Purchase — and tell the app which columns
          hold what. Groups, ledgers (parties, Sales, Purchases and every GST/Cess line) are created
          automatically on commit; no manual matching. The mapping is saved per company + target,
          so next month you drop the file in and skip this screen.
        </p>
      </div>

      {/* Existing mappings, so the operator sees what is already remembered.
          Each row expands to the column→field table so a mapping saved
          against the wrong target (e.g. purchase columns under
          sales_register) is spottable and deletable. */}
      {mappingsQ.data && mappingsQ.data.items.length > 0 && (
        <div className="border border-neutral-200 rounded p-3 bg-white">
          <div className="text-11 uppercase tracking-[0.08em] text-neutral-500 mb-2">Saved mappings</div>
          <ul className="space-y-1">
            {mappingsQ.data.items.map((m) => (
              <SavedMappingRow key={m.id} mapping={m} companyId={companyId} onDeleted={() => qc.invalidateQueries({ queryKey: ['bk.import.mappings', companyId] })} />
            ))}
          </ul>
        </div>
      )}

      <div className="border border-neutral-200 rounded p-3 bg-white">
        <label className="block text-13 font-medium text-neutral-900 mb-2">1. Upload the .xlsx file</label>
        <input
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            setFile(f);
            setPreview(null);
            setColumnMap({});
            setSaved(null);
            setError(null);
          }}
          className="block text-13"
        />
        {file && (
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              disabled={previewMut.isPending}
              onClick={() => previewMut.mutate(file)}
              className="text-13 px-3 py-1 border border-neutral-300 rounded bg-white hover:bg-neutral-50 disabled:opacity-50"
            >
              {previewMut.isPending ? 'Reading…' : 'Read sheets'}
            </button>
            <span className="text-12 text-neutral-500">{file.name}</span>
          </div>
        )}
      </div>

      {preview && (
        <div className="border border-neutral-200 rounded p-3 bg-white space-y-3">
          <div className="flex items-center gap-3 flex-wrap">
            <label className="text-13 font-medium text-neutral-900">2. Pick the sheet:</label>
            <select
              value={sheetName}
              onChange={(e) => {
                setSheetName(e.target.value);
                setColumnMap({});
              }}
              className="text-13 border border-neutral-300 rounded px-2 py-1"
            >
              {preview.sheets.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name} — {s.rowCount} rows
                </option>
              ))}
            </select>
            <label className="text-13 font-medium text-neutral-900 ml-4">Target:</label>
            <select
              value={target}
              onChange={(e) => setTarget(e.target.value as ImportTarget)}
              className="text-13 border border-neutral-300 rounded px-2 py-1"
            >
              {IMPORT_TARGETS.map((t) => (
                <option key={t} value={t}>{TARGET_LABEL[t]}</option>
              ))}
            </select>
          </div>

          {activeSheet && (
            <>
              <div>
                <div className="text-13 font-medium text-neutral-900 mb-1 flex items-center gap-3 flex-wrap">
                  <span>3. Map the columns</span>
                  <span className="text-11 font-normal text-neutral-500">
                    · {activeSheet.columns.length} column{activeSheet.columns.length === 1 ? '' : 's'} · header on row {activeSheet.headerRowIndex}
                  </span>
                  <button
                    type="button"
                    onClick={runAutoMap}
                    className="ml-auto text-11 px-2 py-0.5 border border-neutral-300 rounded bg-white hover:bg-neutral-50 font-normal text-neutral-700"
                    title="Match each column to a field by its header text. Run again after changing the target."
                  >
                    Auto-map by headers
                  </button>
                </div>
                <div className="text-12 text-neutral-500">
                  Columns are auto-mapped from the header row. Anything with an unrecognised
                  header stays as <span className="italic">Ignore</span> — override per column
                  below. Exactly one column must be Date. Amount (INR) or Total is required.
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="text-13 min-w-full border-collapse">
                  <thead>
                    <tr className="border-b border-neutral-200">
                      <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Col</th>
                      <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Header</th>
                      <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Sample</th>
                      <th className="text-left font-medium text-neutral-500 py-1.5">Map to</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeSheet.columns.map((col, idx) => {
                      const header = activeSheet.headerRow[idx] ?? '';
                      const sample = activeSheet.sampleRows[0]?.[idx] ?? '';
                      const val = columnMap[col] ?? 'ignore';
                      return (
                        <tr key={col} className="border-b border-neutral-100">
                          <td className="py-1 pr-3 font-mono text-neutral-700">{col}</td>
                          <td className="py-1 pr-3 text-neutral-700 max-w-[200px] truncate" title={header}>{header || '—'}</td>
                          <td className="py-1 pr-3 text-neutral-500 max-w-[200px] truncate font-mono" title={sample}>
                            {sample || '—'}
                          </td>
                          <td className="py-1">
                            <select
                              value={val}
                              onChange={(e) => updateColumn(col, e.target.value as MappableField)}
                              className="text-12 border border-neutral-300 rounded px-1.5 py-0.5"
                            >
                              {MAPPABLE_FIELDS.map((f) => (
                                <option key={f} value={f}>{MAPPABLE_FIELD_LABEL[f]}</option>
                              ))}
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="flex items-center gap-3 flex-wrap">
                <label className="text-13">
                  <span className="font-medium text-neutral-900 mr-2">Date format:</span>
                  <input
                    value={dateFormat}
                    onChange={(e) => setDateFormat(e.target.value)}
                    className="text-13 border border-neutral-300 rounded px-2 py-0.5 font-mono w-[120px]"
                  />
                </label>
                <span className="text-12 text-neutral-500">{mappedFieldCount} columns mapped</span>
              </div>

              <div className="flex items-center gap-2 pt-2 border-t border-neutral-100">
                <button
                  type="button"
                  disabled={saveMut.isPending || mappedFieldCount === 0}
                  onClick={() => saveMut.mutate()}
                  className="text-13 px-3 py-1 border border-neutral-900 bg-neutral-900 text-white rounded disabled:opacity-50"
                >
                  {saveMut.isPending ? 'Saving…' : 'Save mapping'}
                </button>
                <button
                  type="button"
                  disabled={deriveMut.isPending || !file}
                  onClick={() => deriveMut.mutate()}
                  className="text-13 px-3 py-1 border border-neutral-300 rounded bg-white hover:bg-neutral-50 disabled:opacity-50"
                  title="Runs the saved mapping over this file and shows what would post — nothing is written yet."
                >
                  {deriveMut.isPending ? 'Deriving…' : 'Preview vouchers'}
                </button>
                {saved && <span className="text-12 text-success">{saved}</span>}
              </div>
            </>
          )}
        </div>
      )}

      {derived && (
        <DerivedBatchPanel
          batch={derived}
          companyId={companyId}
          commitPending={commitMut.isPending}
          commitResult={commitResult}
          onCommit={() => commitMut.mutate()}
        />
      )}

      {error && (
        <div className="border-l-2 border-danger bg-danger/10 p-3 text-13 text-danger">
          {error}
        </div>
      )}
    </div>
  );
}

function inr(paise: number): string {
  return (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function DerivedBatchPanel({
  batch,
  companyId,
  commitPending,
  commitResult,
  onCommit,
}: {
  batch: ClassifiedBatch;
  companyId: string;
  commitPending: boolean;
  commitResult: CommitImportResult | null;
  onCommit: () => void;
}) {
  const { totals, vouchers, proposals, flags, counts, classification } = batch;
  const allBalanced = vouchers.every((v) => v.balanced);
  const alreadyCommitted = commitResult !== null;
  return (
    <div className="border border-neutral-200 rounded p-3 bg-white space-y-3">
      <div className="text-11 uppercase tracking-[0.08em] text-neutral-500">
        {alreadyCommitted ? 'Import committed' : 'Derived preview — nothing posted yet'}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-13">
        <Stat label="Rows scanned" value={String(totals.rowsScanned)} />
        <Stat label="Vouchers derived" value={String(totals.rowsDerived)} />
        <Stat label="Total (INR)" value={`₹ ${inr(totals.totalPaise)}`} />
        <Stat label="Currencies" value={totals.currencies.join(', ') || '—'} />
      </div>

      {/* Idempotency counts — the four numbers that matter (§3.4).
          `skipped` rows whose only blocker is an unresolved party are
          counted as "Will auto-create" instead of warn: the backend
          creates the proposed ledgers and re-classifies them on commit. */}
      {(() => {
        const willAutoResolve = Math.min(counts.skipped, proposals.length);
        const trulyBlocked = Math.max(0, counts.skipped - proposals.length);
        return (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-13 border-t border-neutral-100 pt-3">
            <Stat label="New" value={String(counts.new)} tone="new" />
            <Stat label="Unchanged (skip)" value={String(counts.unchanged)} tone="muted" />
            <Stat label="Changed (skip)" value={String(counts.changed)} tone={counts.changed > 0 ? 'warn' : 'muted'} />
            <Stat
              label={trulyBlocked > 0 ? 'Unresolved party' : willAutoResolve > 0 ? 'Will auto-create' : 'Unresolved party'}
              value={String(counts.skipped)}
              tone={trulyBlocked > 0 ? 'warn' : willAutoResolve > 0 ? 'new' : 'muted'}
            />
          </div>
        );
      })()}

      <div className="text-12 text-neutral-500 flex gap-3">
        <span className={allBalanced ? 'text-success' : 'text-danger'}>
          {allBalanced ? '✓ every voucher balances' : '⚠ one or more vouchers do not balance'}
        </span>
        <span>·</span>
        <span>{proposals.length} new party proposals</span>
        <span>·</span>
        <span className={flags.length ? 'text-warning' : 'text-neutral-500'}>{flags.length} row flags</span>
      </div>

      {/* Commit button + result. Nothing else on the page can post.
          `postable` includes `skipped` rows whose only blocker is an
          unresolved party (= one of the proposals) — the backend creates
          those ledgers and reclassifies them to `new` before posting. */}
      {(() => {
        const willAutoResolve = Math.min(counts.skipped, proposals.length);
        const postable = counts.new + willAutoResolve;
        const label =
          commitPending ? 'Committing…' :
          alreadyCommitted ? 'Committed' :
          `Commit ${postable} voucher${postable === 1 ? '' : 's'}`;
        const title =
          postable === 0
            ? 'No vouchers to commit.'
            : willAutoResolve > 0
              ? `Create ${proposals.length} party ledger${proposals.length === 1 ? '' : 's'} and post ${postable} voucher${postable === 1 ? '' : 's'}.`
              : `Post ${postable} new voucher${postable === 1 ? '' : 's'} to the ledger.`;
        return (
      <div className="flex items-center gap-3 flex-wrap pt-2 border-t border-neutral-100">
        <button
          type="button"
          disabled={commitPending || postable === 0 || alreadyCommitted}
          onClick={onCommit}
          className="text-13 px-3 py-1 border border-neutral-900 bg-neutral-900 text-white rounded disabled:opacity-40"
          title={title}
        >
          {label}
        </button>
        {!alreadyCommitted && willAutoResolve > 0 && (
          <span className="text-12 text-neutral-500">
            also creates {proposals.length} party ledger{proposals.length === 1 ? '' : 's'} under Sundry Debtors / Creditors
          </span>
        )}
        {commitResult && (
          <span className="text-13 text-success">
            ✓ {commitResult.vouchersCreated} posted · {commitResult.ledgersCreated} ledger{commitResult.ledgersCreated === 1 ? '' : 's'} created · {commitResult.vouchersSkipped} skipped
          </span>
        )}
      </div>
        );
      })()}
      {commitResult && commitResult.vouchersCreated > 0 && (
        <div className="border-t border-neutral-100 pt-3">
          <div className="text-11 uppercase tracking-[0.08em] text-neutral-500 mb-2">What's next</div>
          <div className="flex flex-wrap gap-2">
            <Link
              to={`/workstation/services/bookkeeping/companies/${companyId}/reports/trial-balance`}
              className="text-13 px-3 py-1.5 border border-neutral-300 rounded bg-white hover:bg-neutral-50"
            >
              Trial Balance →
            </Link>
            <Link
              to={`/workstation/services/bookkeeping/companies/${companyId}/reports/profit-and-loss`}
              className="text-13 px-3 py-1.5 border border-neutral-300 rounded bg-white hover:bg-neutral-50"
            >
              Profit &amp; Loss →
            </Link>
            <Link
              to={`/workstation/services/bookkeeping/companies/${companyId}/reports/balance-sheet`}
              className="text-13 px-3 py-1.5 border border-neutral-300 rounded bg-white hover:bg-neutral-50"
            >
              Balance Sheet →
            </Link>
            <Link
              to={`/workstation/services/bookkeeping/companies/${companyId}/masters/ledgers`}
              className="text-13 px-3 py-1.5 border border-neutral-300 rounded bg-white hover:bg-neutral-50"
            >
              Ledgers →
            </Link>
          </div>
        </div>
      )}

      {commitResult && commitResult.errors.length > 0 && (
        <details open className="border-l-2 border-danger bg-danger/10 p-2">
          <summary className="cursor-pointer text-12 text-danger font-medium">
            {commitResult.errors.length} row{commitResult.errors.length === 1 ? '' : 's'} could not be posted
          </summary>
          <ul className="mt-1 space-y-0.5">
            {commitResult.errors.map((e, i) => (
              <li key={i} className="text-12 text-danger">
                <span className="font-mono">R{e.rowNumber}</span> — {e.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      {proposals.length > 0 && (
        <details open className="border-t border-neutral-100 pt-2">
          <summary className="cursor-pointer text-13 font-medium text-neutral-900">
            New party ledgers ({proposals.length})
          </summary>
          <ul className="mt-2 space-y-1">
            {proposals.map((p) => (
              <li key={p.normalizedName} className="text-13 text-neutral-700">
                <span className="font-medium">{p.name}</span>
                <span className="text-neutral-500"> · {p.group === 'sundry_debtors' ? 'Sundry Debtors' : 'Sundry Creditors'}</span>
                <span className="text-neutral-500"> · {p.occurrenceCount} row{p.occurrenceCount === 1 ? '' : 's'}</span>
                {p.fuzzyMatches.length > 0 && (
                  <span className="ml-2 text-warning text-12">
                    ⚠ similar to {p.fuzzyMatches.map((m) => `"${m.name}"`).join(', ')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      {flags.length > 0 && (
        <details className="border-t border-neutral-100 pt-2">
          <summary className="cursor-pointer text-13 font-medium text-warning">
            Row flags ({flags.length})
          </summary>
          <ul className="mt-2 space-y-1">
            {flags.map((f, i) => (
              <li key={i} className="text-12 text-warning">
                <span className="font-mono">R{f.rowNumber}</span> · <span className="font-medium">{f.kind}</span> — {f.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      <details className="border-t border-neutral-100 pt-2">
        <summary className="cursor-pointer text-13 font-medium text-neutral-900">
          Derived vouchers ({vouchers.length})
        </summary>
        <div className="mt-2 overflow-x-auto">
          <table className="text-13 min-w-full border-collapse">
            <thead>
              <tr className="border-b border-neutral-200">
                <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Row</th>
                <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Status</th>
                <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Date</th>
                <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Inv/Bill</th>
                <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Party</th>
                <th className="text-left font-medium text-neutral-500 py-1.5 pr-3">Cur</th>
                <th className="text-right font-medium text-neutral-500 py-1.5 pr-3">Total (INR)</th>
                <th className="text-left font-medium text-neutral-500 py-1.5">Bal</th>
              </tr>
            </thead>
            <tbody>
              {vouchers.map((v) => {
                const cls = classification[v.rowNumber];
                const status = cls?.existence ?? 'new';
                const statusTone =
                  status === 'new' ? 'text-success' :
                  status === 'changed' ? 'text-warning' :
                  'text-neutral-500';
                return (
                  <tr key={v.rowNumber} className="border-b border-neutral-100">
                    <td className="py-1 pr-3 font-mono text-neutral-500">{v.rowNumber}</td>
                    <td className={`py-1 pr-3 text-12 uppercase tracking-wide ${statusTone}`}>
                      {status}
                      {status === 'changed' && cls?.changedFields && (
                        <span className="ml-1 text-11 text-neutral-500 normal-case">
                          ({cls.changedFields.join(', ')})
                        </span>
                      )}
                    </td>
                    <td className="py-1 pr-3 text-neutral-700">{v.date}</td>
                    <td className="py-1 pr-3 text-neutral-700">{v.invoiceOrBillNo ?? '—'}</td>
                    <td className="py-1 pr-3 text-neutral-700">
                      {v.partyName}
                      {v.partyLedgerId === null && (
                        <span className="ml-1 text-11 text-warning">new</span>
                      )}
                    </td>
                    <td className="py-1 pr-3 text-neutral-500">{v.currency}</td>
                    <td className="py-1 pr-3 text-right font-mono">{inr(v.totalPaise)}</td>
                    <td className="py-1">
                      {v.balanced ? <span className="text-success">✓</span> : <span className="text-danger">✗</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

/**
 * One row of the "Saved mappings" list, expandable into the full
 * column → field table + a Delete button. Only here because the plain
 * read-only line hid broken-against-target mistakes (purchase columns
 * saved under sales_register show up as "11 columns mapped" and nothing
 * else — you can't tell by looking, and you can't un-save).
 */
function SavedMappingRow({
  mapping,
  companyId,
  onDeleted,
}: {
  mapping: ImportMapping;
  companyId: string;
  onDeleted: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const deleteMut = useMutation({
    mutationFn: () => bookkeepingAccountingApi.deleteImportMapping(companyId, mapping.id),
    onSuccess: () => {
      setErr(null);
      setConfirming(false);
      onDeleted();
    },
    onError: (e: Error) => setErr(e.message),
  });

  const entries = Object.entries(mapping.columnMapJson)
    .sort(([a], [b]) => (a.length === b.length ? a.localeCompare(b) : a.length - b.length));

  // Summary-level delete button so the operator doesn't have to expand
  // the row every time they want to clear a stale mapping. The button
  // uses onClick with stopPropagation to stay inside the summary without
  // toggling the <details> expander.
  const summaryDelete = !confirming ? (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setErr(null);
        setConfirming(true);
      }}
      className="text-11 px-2 py-0.5 border border-neutral-300 text-neutral-600 rounded hover:bg-danger/10 hover:border-danger/50 hover:text-danger"
    >
      Delete
    </button>
  ) : (
    <span className="flex items-center gap-1.5">
      <span className="text-11 text-neutral-700">Delete?</span>
      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); deleteMut.mutate(); }}
        disabled={deleteMut.isPending}
        className="text-11 px-2 py-0.5 border border-danger bg-danger text-white rounded disabled:opacity-50"
      >
        {deleteMut.isPending ? 'Deleting…' : 'Yes'}
      </button>
      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setConfirming(false); }}
        disabled={deleteMut.isPending}
        className="text-11 px-2 py-0.5 border border-neutral-300 text-neutral-700 rounded hover:bg-neutral-50"
      >
        Cancel
      </button>
    </span>
  );

  return (
    <li className="text-13 text-neutral-700 border border-transparent hover:border-neutral-200 rounded">
      <details>
        <summary className="flex items-center gap-2 cursor-pointer px-2 py-1 list-none [&::-webkit-details-marker]:hidden">
          <span className="text-neutral-400 text-11 w-3">▸</span>
          <span className="font-medium">{TARGET_LABEL[mapping.target]}</span>
          <span className="text-neutral-500">·</span>
          <span className="text-neutral-500">Sheet <span className="font-mono">{mapping.sheetName}</span></span>
          <span className="text-neutral-500">·</span>
          <span className="text-neutral-500">header row {mapping.headerRow}</span>
          <span className="text-neutral-500">·</span>
          <span className="text-neutral-500">{entries.length} columns mapped</span>
          <span className="text-neutral-400 ml-auto">v{mapping.version}</span>
          {summaryDelete}
          {err && <span className="text-11 text-danger ml-1">{err}</span>}
        </summary>
        <div className="px-5 pb-2 pt-1 space-y-2">
          <div className="text-12 text-neutral-500">
            Date format: <span className="font-mono text-neutral-700">{mapping.dateFormat}</span>
            {Object.keys(mapping.currencyAliasesJson ?? {}).length > 0 && (
              <> · {Object.keys(mapping.currencyAliasesJson).length} currency aliases</>
            )}
          </div>
          <table className="text-12 border-collapse">
            <thead>
              <tr className="text-neutral-500">
                <th className="text-left font-medium pr-6 pb-1">Column</th>
                <th className="text-left font-medium pb-1">Field</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(([col, field]) => (
                <tr key={col} className="border-t border-neutral-100">
                  <td className="font-mono text-neutral-700 pr-6 py-0.5">{col}</td>
                  <td className={`py-0.5 ${field === 'ignore' ? 'text-neutral-400' : 'text-neutral-900'}`}>
                    {MAPPABLE_FIELD_LABEL[field]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center gap-2 pt-1">
            {!confirming ? (
              <button
                type="button"
                onClick={() => { setErr(null); setConfirming(true); }}
                className="text-12 px-2 py-0.5 border border-neutral-300 text-neutral-700 rounded hover:bg-neutral-50"
              >
                Delete mapping
              </button>
            ) : (
              <>
                <span className="text-12 text-neutral-700">Delete this saved mapping?</span>
                <button
                  type="button"
                  onClick={() => deleteMut.mutate()}
                  disabled={deleteMut.isPending}
                  className="text-12 px-2 py-0.5 border border-danger bg-danger text-white rounded disabled:opacity-50"
                >
                  {deleteMut.isPending ? 'Deleting…' : 'Yes, delete'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  disabled={deleteMut.isPending}
                  className="text-12 px-2 py-0.5 border border-neutral-300 text-neutral-700 rounded hover:bg-neutral-50"
                >
                  Cancel
                </button>
              </>
            )}
            {err && <span className="text-12 text-danger">{err}</span>}
          </div>
        </div>
      </details>
    </li>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'new' | 'warn' | 'muted' }) {
  const valueClass =
    tone === 'new' ? 'text-success' :
    tone === 'warn' ? 'text-warning' :
    tone === 'muted' ? 'text-neutral-500' :
    'text-neutral-900';
  return (
    <div>
      <div className="text-11 uppercase tracking-[0.08em] text-neutral-400">{label}</div>
      <div className={`text-15 font-medium tabular-nums ${valueClass}`}>{value}</div>
    </div>
  );
}
