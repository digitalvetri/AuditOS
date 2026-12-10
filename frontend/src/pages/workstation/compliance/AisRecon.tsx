import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowUpFromLine, Download, FileText, Loader2 } from 'lucide-react';
import { useAuth } from '@/platform/auth/AuthContext';
import { can } from '@/platform/rbac/can';
import { Button } from '@/components/Button';
import { useToast } from '@/components/Toast';
import { ListHeader } from '@/modules/workstation/listUi';

/**
 * AIS reconciliation — PR 1 scope.
 *
 * The page uploads one AIS PDF and gets back an xlsx with one sheet per
 * recognised Part B category plus a Summary sheet. No persistence, no
 * matching against the books — the matcher lands in PR 2 once the firm
 * has supplied a sample AIS PDF to tune the parser against. The page says
 * so plainly at the top; the sidebar entry stays labelled "AIS
 * reconciliation" because that is where this will fully live.
 *
 * Download uses raw fetch for the blob — services/api.ts parses JSON only.
 */
export function AisReconPage() {
  const { session } = useAuth();
  const role = session?.role.code;
  const allowed =
    can(role, 'workstation.service.read', 'self') ||
    can(role, 'tools.audit_automation.access', 'self');
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);

  const convert = useMutation({
    mutationFn: async (f: File) => {
      const form = new FormData();
      form.append('pdf', f);
      const res = await fetch('/api/ais-recon/convert', {
        method: 'POST',
        credentials: 'include',
        body: form,
      });
      if (!res.ok) {
        const text = await res.text();
        let msg = res.statusText || 'The PDF could not be converted.';
        try {
          const json = text ? JSON.parse(text) : null;
          if (json?.error?.message) msg = json.error.message;
        } catch { /* non-JSON body — keep the status text */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const found = Number(res.headers.get('X-AIS-Categories-Found') ?? '0');
      const rows = Number(res.headers.get('X-AIS-Rows-Total') ?? '0');
      const disposition = res.headers.get('Content-Disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(disposition);
      const filename = match?.[1] ?? f.name.replace(/\.pdf$/i, '') + '.xlsx';
      return { blob, filename, found, rows };
    },
    onSuccess: ({ blob, filename, found, rows }) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.push(
        'success',
        found === 0
          ? 'Converted — but no known AIS sections were found in this PDF. See the Summary sheet.'
          : `Converted · ${found} section${found === 1 ? '' : 's'} · ${rows} row${rows === 1 ? '' : 's'}.`,
      );
    },
    onError: (err: Error) => toast.push('error', err.message),
  });

  if (!allowed) {
    return (
      <div className="m-page max-w-[800px]">
        <ListHeader title="AIS reconciliation" />
        <p className="text-13 text-neutral-500">
          Your role does not include AIS reconciliation. Ask an Operations Manager to widen your access.
        </p>
      </div>
    );
  }

  const onPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    if (f && !/\.pdf$/i.test(f.name)) {
      toast.push('error', 'Pick a PDF. The AIS portal gives you one.');
      e.target.value = '';
      return;
    }
    setFile(f);
  };

  return (
    <div className="m-page max-w-[800px]">
      <ListHeader
        title="AIS reconciliation"
        meta="Upload a client's AIS PDF; download an Excel with one sheet per section (TDS, TCS, Interest, Dividend, GSTR-3B turnover) plus a Summary."
      />

      <div className="border-l-2 border-amber bg-white px-4 py-3 mb-5 rounded-r-md">
        <div className="text-13 font-semibold text-neutral-900">PR 1 — converter only</div>
        <p className="text-12 text-neutral-600 mt-1 max-w-[560px]">
          This iteration converts the AIS PDF to a structured Excel. Matching against the client's
          books (the "reconciliation" half) lands in a follow-up update once we have a real AIS PDF
          to tune the parser against. For now, download the Excel and reconcile it the usual way.
        </p>
      </div>

      <section className="bg-white border border-neutral-200 rounded-lg p-5">
        <div className="flex items-start gap-4 flex-wrap">
          <div className="min-w-0 flex-1">
            <label
              className="inline-flex items-center gap-2 h-10 px-4 text-13 font-medium rounded-md border border-dashed border-neutral-300 bg-neutral-50 text-neutral-700 cursor-pointer hover:bg-neutral-100"
              onClick={() => input.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') input.current?.click(); }}
            >
              <ArrowUpFromLine size={16} />
              Choose AIS PDF
            </label>
            <input
              ref={input}
              type="file"
              accept="application/pdf,.pdf"
              className="sr-only"
              onChange={onPicked}
              disabled={convert.isPending}
            />
            {file ? (
              <div className="mt-3 flex items-center gap-2 text-13 text-neutral-700">
                <FileText size={14} className="text-neutral-400" />
                <span className="truncate">{file.name}</span>
                <span className="text-11 text-neutral-400 tabular-nums">· {(file.size / 1024).toFixed(0)} KB</span>
                <button
                  type="button"
                  onClick={() => { setFile(null); if (input.current) input.current.value = ''; }}
                  className="ml-2 text-12 text-neutral-500 hover:text-neutral-800 underline"
                  disabled={convert.isPending}
                >
                  change
                </button>
              </div>
            ) : (
              <p className="text-12 text-neutral-500 mt-2">
                Max 20 MB. The PDF must be the one downloaded directly from incometax.gov.in — a scanned copy will not work.
              </p>
            )}
          </div>

          <Button
            variant="primary"
            disabled={!file || convert.isPending}
            onClick={() => { if (file) convert.mutate(file); }}
          >
            {convert.isPending ? (<><Loader2 size={14} className="mr-1.5 animate-spin" />Converting…</>) : (<><Download size={14} className="mr-1.5" />Convert &amp; download</>)}
          </Button>
        </div>
      </section>

      <p className="text-12 text-neutral-500 mt-4 max-w-[560px]">
        How it works: we read the PDF text, find the Part B category headers (TDS/TCS, Interest,
        Dividend, GSTR-3B turnover) and emit one sheet per section. Rows that fall outside those
        headers are listed in the Summary sheet as skipped, with the page number, so nothing is
        dropped silently.
      </p>
    </div>
  );
}
