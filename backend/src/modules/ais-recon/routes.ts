/**
 * /api/ais-recon — AIS PDF → Excel.
 *
 * PR 1 is the converter only: upload one AIS PDF (as downloaded from the
 * income-tax portal), receive an xlsx with one sheet per recognised Part B
 * category (TDS, TCS, Interest, Dividend, GSTR-3B turnover) plus a Summary
 * sheet with the taxpayer header.
 *
 * Deliberately stateless — no Prisma writes, no local storage, no
 * persistence. The matching engine, job history and row-level actions land
 * in PR 2 once the firm has supplied a real AIS PDF the parser can be tuned
 * against. The module structure (routes.ts / convert.ts) mirrors tds-recon
 * so the later PR drops `parse.ts` + `match.ts` into the same folder.
 */
import { Router } from 'express'
import multer from 'multer'
import { ApiError, handler } from '../../lib/http.js'
import { can, requireSession } from '../../platform/auth.js'
import { writeAudit } from '../../platform/audit.js'
import { scanUploads } from '../../platform/virusScan.js'
import { ToolError } from '../tools/services/errors.js'
import { convertAisPdfToExcel } from './convert.js'

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } })

export const aisReconRouter = Router()

/**
 * POST /api/ais-recon/convert
 *
 * Multipart with field name `pdf`. Returns the Excel as application/
 * vnd.openxmlformats... with a Content-Disposition carrying a filename
 * built from the taxpayer PAN + AY, falling back to the original filename.
 *
 * Permission: `workstation.service.read` OR `tools.audit_automation.access`
 * — same gate the 26AS reconciliation route uses.
 */
aisReconRouter.post('/convert', upload.single('pdf'), scanUploads, handler(async (req, res) => {
  const session = requireSession(req)
  if (!can(session, 'workstation.service.read') && !can(session, 'tools.audit_automation.access')) {
    throw ApiError.forbidden()
  }
  const file = req.file
  if (!file) throw ApiError.badRequest('Attach the AIS PDF as the `pdf` field.', { pdf: 'Required.' })
  if (!/\.pdf$/i.test(file.originalname) && file.mimetype !== 'application/pdf') {
    throw ApiError.badRequest('This endpoint only accepts a PDF. Re-download from the income-tax portal.', { pdf: 'Must be a PDF.' })
  }

  let result
  try {
    result = await convertAisPdfToExcel(file.buffer)
  } catch (err) {
    if (err instanceof ToolError) throw ApiError.unprocessable(err.code, err.message, err.details)
    throw err
  }

  const filename = (() => {
    const base = result.taxpayer.pan && result.taxpayer.assessmentYear
      ? `AIS_${result.taxpayer.pan}_AY${result.taxpayer.assessmentYear}`
      : file.originalname.replace(/\.pdf$/i, '') || 'ais-recon'
    return `${base}.xlsx`
  })()

  await writeAudit({
    req, actorUserId: session.userId, action: 'ais_recon.convert',
    entityType: 'AisReconJob', entityId: `pdf:${file.originalname}`,
    after: {
      taxpayer: result.taxpayer,
      categories: result.categories,
      skipped_count: result.skipped.length,
      pdf_bytes: file.size,
    },
  })

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  // Headers the client reads to show a toast without parsing the Excel.
  res.setHeader('X-AIS-Categories-Found', String(result.categories.length))
  res.setHeader('X-AIS-Rows-Total', String(result.categories.reduce((n, c) => n + c.rows, 0)))
  res.end(result.bytes)
}))
