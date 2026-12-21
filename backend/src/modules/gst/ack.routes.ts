import crypto from 'node:crypto'
import { branchLabel } from './branch.js'
import { Router } from 'express'
import multer from 'multer'
import { prisma, alive } from '../../lib/prisma.js'
import { ApiError, handler, ok } from '../../lib/http.js'
import { requireSession } from '../../platform/auth.js'
import { writeAudit } from '../../platform/audit.js'
import { signedLink } from '../../platform/signedUrl.js'
import { scanUploads } from '../../platform/virusScan.js'
import { requireWorkstation } from '../../platform/workstation/scope.js'
import {
  CLIENT_DOC_MAX_MB, CLIENT_DOC_MIME, clientDocContentMatches, clientDocumentStorage,
} from '../workstation/client-folders.routes.js'
import { periodScopeWhere } from './routes.js'

/**
 * GST Filing → the filed return's ACKNOWLEDGEMENT, next to its ARN.
 *
 *   POST /api/gst/periods/:id/stages/:stage/ack   multipart `file` (gst.manage)
 *   GET  /api/gst/periods/:id/stages/:stage/ack   → { url } a short-lived link that opens it
 *
 * The file is stored as a client document in that client's GST Returns
 * folder (so it is also found under the client's Documents), and the return
 * points at it. Uploading again replaces it with a new version.
 */
export const gstAckRouter = Router()

const RETURN: Record<string, string> = { gstr1: 'GSTR-1', gstr3b: 'GSTR-3B' }
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const label = (period: string) => `${MON[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`

async function filingFor(req: Parameters<typeof requireSession>[0], write: boolean) {
  const session = requireSession(req)
  const returnType = RETURN[req.params.stage]
  if (!returnType) throw ApiError.notFound()
  const scope = write
    ? requireWorkstation(session, 'workstation.gst.manage')
    : requireWorkstation(session, 'workstation.gst.read', 'workstation.gst.manage')
  const period = await prisma.gstCompliancePeriod.findFirst({
    where: { ...alive, id: req.params.id, ...(await periodScopeWhere(session, scope)) },
    include: {
      filings: { where: { ...alive, returnType } },
      gstProfile: { select: { isMain: true, branchName: true, state: true, gstin: true, client: { select: { id: true, organisationId: true, companyName: true } } } },
    },
  })
  if (!period) throw ApiError.notFound()
  const filing = period.filings[0]
  if (!filing) throw ApiError.notFound('This return has not been started yet.')
  return { session, period, filing, returnType, client: period.gstProfile.client }
}

const upload = () => multer({ storage: multer.memoryStorage(), limits: { fileSize: CLIENT_DOC_MAX_MB * 1024 * 1024, files: 1 } })

gstAckRouter.post('/periods/:id/stages/:stage/ack', (req, res, next) => {
  upload().single('file')(req, res, (err: unknown) => {
    if (!err) return scanUploads(req, res, next)
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
      return next(ApiError.unprocessable('too_large', `File is larger than the ${CLIENT_DOC_MAX_MB} MB limit.`))
    }
    next(ApiError.badRequest('Upload could not be read.'))
  })
}, handler(async (req, res) => {
  const { session, period, filing, returnType, client } = await filingFor(req, true)
  const file = req.file
  if (!file) throw ApiError.badRequest('Choose a file to upload.')
  const ext = (file.originalname.split('.').pop() ?? '').toLowerCase()
  const mimeType = CLIENT_DOC_MIME[ext]
  if (!mimeType) throw ApiError.unprocessable('file_type', `Allowed types: ${Object.keys(CLIENT_DOC_MIME).join(', ').toUpperCase()}.`)
  if (!clientDocContentMatches(file.buffer, ext)) {
    throw ApiError.unprocessable('file_content', `This file's content does not match its .${ext} extension.`)
  }

  const code = 'folder_gst_returns'
  const category = await prisma.documentCategory.upsert({
    where: { code }, update: {},
    create: { organisationId: client.organisationId, code, name: 'GST Returns', description: 'Files uploaded into the GST Returns folder.', sortOrder: 100 },
  })
  // A branch's file names the branch and GSTIN, so two branches' files never look alike.
  const branch = branchLabel(period.gstProfile)
  const name = `${returnType} ${label(period.period)} acknowledgement${branch ? ` — ${branch} (${period.gstProfile.gstin})` : ''}`
  const safe = file.originalname.replace(/[^A-Za-z0-9._-]/g, '_').slice(-120)
  const existing = filing.ackDocumentId
    ? await prisma.clientDocument.findFirst({ where: { id: filing.ackDocumentId, ...alive }, select: { id: true, currentVersion: true } })
    : null
  const docId = existing?.id ?? crypto.randomUUID()
  const version = (existing?.currentVersion ?? 0) + 1
  const key = `${client.id}/${docId}/${crypto.randomUUID()}-${safe}`
  await clientDocumentStorage.put(key, file.buffer)

  await prisma.$transaction([
    existing
      ? prisma.clientDocument.update({ where: { id: docId }, data: { currentVersion: version, status: 'uploaded' } })
      : prisma.clientDocument.create({
          data: { id: docId, clientId: client.id, categoryId: category.id, name, status: 'uploaded', currentVersion: 1, createdBy: session.userId },
        }),
    prisma.clientDocumentVersion.create({
      data: {
        documentId: docId, version, fileKey: key, originalName: file.originalname, mimeType,
        sizeBytes: file.size, uploadedBy: session.employeeId ?? session.userId, reviewStatus: 'uploaded',
      },
    }),
    prisma.gstFiling.update({ where: { id: filing.id }, data: { ackDocumentId: docId, updatedBy: session.userId } }),
  ])
  await writeAudit({
    actorUserId: session.userId, action: 'gst_filing.ack_uploaded', entityType: 'GstFiling', entityId: filing.id,
    after: { document_id: docId, version, file: file.originalname }, req,
  })
  ok(res, { document_id: docId, version, name }, 201)
}))

gstAckRouter.get('/periods/:id/stages/:stage/ack', handler(async (req, res) => {
  const { session, filing } = await filingFor(req, false)
  if (!filing.ackDocumentId) throw ApiError.notFound('No acknowledgement uploaded for this return.')
  const v = await prisma.clientDocumentVersion.findFirst({
    where: { documentId: filing.ackDocumentId, document: alive },
    orderBy: { version: 'desc' },
    select: { id: true },
  })
  if (!v) throw ApiError.notFound('No acknowledgement uploaded for this return.')
  ok(res, signedLink(`/api/workstation-documents/${v.id}/download`, `workstation-document:${v.id}`, session.userId))
}))
