import { Router } from 'express'
import { z } from 'zod'
import { prisma, alive } from '../../lib/prisma.js'
import { ApiError, handler, ok } from '../../lib/http.js'
import { requireSession, type Session } from '../../platform/auth.js'
import { writeAudit } from '../../platform/audit.js'
import { notifyEmployee, notifyUser, partnerTierRecipients } from '../../platform/notify.js'
import { isAccountAdmin } from '../../platform/roleRank.js'
import { assertCanSeeClient, requireWorkstation } from '../../platform/workstation/scope.js'
import { buildClientFolders } from './client-folders.routes.js'
import { GATED_ROLE, isGated } from './folder-access-gate.js'

/**
 * Intern folder access (see folder-access-gate.ts).
 *
 *   POST /api/folder-access/request          Intern: { client_id, folder_key, reason }
 *   GET  /api/folder-access?status=&employee_id=   Admin: requests and grants
 *   POST /api/folder-access/grant            Admin: { employee_id, client_id, folder_key }
 *   POST /api/folder-access/:id/approve      Admin
 *   POST /api/folder-access/:id/reject       Admin: { note? }
 *   POST /api/folder-access/:id/revoke       Admin (turn off)
 *
 * Admin = Admin or Super Admin.
 */
export const folderAccessRouter = Router()

const PAGE = '/workstation/folder-access'

function requireAdmin(session: Session) {
  if (!isAccountAdmin(session)) throw ApiError.forbidden('Only an Admin can manage folder access.')
}

function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data)
  if (!r.success) throw ApiError.badRequest(r.error.issues[0]?.message ?? 'Invalid request.')
  return r.data
}

/** The folder's label as the given viewer's listing names it; 404 if absent. */
async function folderLabel(who: Session, clientId: string, folderKey: string) {
  const client = await prisma.client.findFirst({ where: { id: clientId, ...alive }, select: { id: true, organisationId: true, companyName: true } })
  if (!client) throw ApiError.notFound('Client not found.')
  const folder = (await buildClientFolders(who, client)).find((f) => f.key === folderKey)
  if (!folder) throw ApiError.notFound('Folder not found.')
  return { client, label: folder.label }
}

type Row = Awaited<ReturnType<typeof prisma.folderAccessGrant.findFirstOrThrow>>

async function toApi(rows: Row[]) {
  const [emps, clients, users] = await Promise.all([
    prisma.employee.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.employeeId))] } }, select: { id: true, fullName: true, employeeCode: true } }),
    prisma.client.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.clientId))] } }, select: { id: true, companyName: true, clientCode: true } }),
    prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.decidedByUserId).filter((x): x is string => !!x))] } },
      select: { id: true, email: true, employee: { select: { fullName: true } } },
    }),
  ])
  const e = new Map(emps.map((x) => [x.id, x]))
  const c = new Map(clients.map((x) => [x.id, x]))
  const u = new Map(users.map((x) => [x.id, x.employee?.fullName ?? x.email]))
  return rows.map((r) => ({
    id: r.id,
    employee_id: r.employeeId,
    employee_name: e.get(r.employeeId)?.fullName ?? 'Unknown',
    employee_code: e.get(r.employeeId)?.employeeCode ?? '',
    client_id: r.clientId,
    client_name: c.get(r.clientId)?.companyName ?? 'Unknown client',
    client_code: c.get(r.clientId)?.clientCode ?? '',
    folder_key: r.folderKey,
    folder_label: r.folderLabel,
    status: r.status,
    reason: r.reason,
    requested_at: r.requestedAt.toISOString(),
    decided_by: r.decidedByUserId ? u.get(r.decidedByUserId) ?? null : null,
    decided_at: r.decidedAt?.toISOString() ?? null,
    decision_note: r.decisionNote,
  }))
}

// ── Intern asks ───────────────────────────────────────────────────────────
folderAccessRouter.post('/request', handler(async (req, res) => {
  const session = requireSession(req)
  if (!isGated(session) || !session.employeeId) throw ApiError.badRequest('Only interns request folder access.')
  const body = parse(z.object({
    client_id: z.string().min(1),
    folder_key: z.string().min(1).max(120),
    reason: z.string().trim().min(3, 'Say why you need this folder.').max(500),
  }), req.body)
  const scope = requireWorkstation(session, 'workstation.document.read', 'workstation.document.manage')
  await assertCanSeeClient(session, scope, body.client_id)
  const { client, label } = await folderLabel(session, body.client_id, body.folder_key)

  const key = { employeeId_clientId_folderKey: { employeeId: session.employeeId, clientId: client.id, folderKey: body.folder_key } }
  const existing = await prisma.folderAccessGrant.findUnique({ where: key })
  if (existing?.status === 'approved') throw ApiError.conflict('already_approved', 'You already have access to this folder.')
  if (existing?.status === 'pending') throw ApiError.conflict('already_pending', 'Your request is already waiting for an Admin.')

  const row = await prisma.folderAccessGrant.upsert({
    where: key,
    create: {
      organisationId: client.organisationId, employeeId: session.employeeId, clientId: client.id,
      folderKey: body.folder_key, folderLabel: label, reason: body.reason,
    },
    update: {
      folderLabel: label, status: 'pending', reason: body.reason, requestedAt: new Date(),
      decidedByUserId: null, decidedAt: null, decisionNote: null,
    },
  })
  await writeAudit({ actorUserId: session.userId, action: 'folder_access.requested', entityType: 'FolderAccessGrant', entityId: row.id, after: { client: client.companyName, folder: label }, req })

  const me = await prisma.employee.findUnique({ where: { id: session.employeeId }, select: { fullName: true } })
  for (const r of await partnerTierRecipients(prisma, client.organisationId)) {
    void notifyUser({
      userId: r.userId, type: 'folder_access.requested', module: 'document',
      title: 'Folder access request',
      body: `${me?.fullName ?? 'An intern'} asks for ${label} of ${client.companyName}: ${body.reason}`,
      entityType: 'FolderAccessGrant', entityId: row.id, actionUrl: PAGE,
    }).catch(() => {})
  }
  ok(res, (await toApi([row]))[0])
}))

// ── Admin views ───────────────────────────────────────────────────────────
folderAccessRouter.get('/', handler(async (req, res) => {
  const session = requireSession(req)
  requireAdmin(session)
  const q = parse(z.object({
    status: z.enum(['pending', 'approved', 'rejected', 'revoked', 'all']).optional(),
    employee_id: z.string().optional(),
  }), req.query)
  const me = await prisma.user.findUnique({ where: { id: session.userId }, select: { organisationId: true } })
  const rows = await prisma.folderAccessGrant.findMany({
    where: {
      ...(me?.organisationId ? { organisationId: me.organisationId } : {}),
      ...(q.status && q.status !== 'all' ? { status: q.status } : {}),
      ...(q.employee_id ? { employeeId: q.employee_id } : {}),
    },
    orderBy: [{ requestedAt: 'desc' }],
    take: 1000,
  })
  const pending = await prisma.folderAccessGrant.count({
    where: { ...(me?.organisationId ? { organisationId: me.organisationId } : {}), status: 'pending' },
  })
  ok(res, { items: await toApi(rows), pending })
}))

// ── Admin gives access without a request ──────────────────────────────────
folderAccessRouter.post('/grant', handler(async (req, res) => {
  const session = requireSession(req)
  requireAdmin(session)
  const body = parse(z.object({ employee_id: z.string().min(1), client_id: z.string().min(1), folder_key: z.string().min(1).max(120) }), req.body)
  const intern = await prisma.user.findFirst({
    where: { employeeId: body.employee_id, deletedAt: null, role: { code: GATED_ROLE } },
    select: { id: true },
  })
  if (!intern) throw ApiError.badRequest('Folder access is only for interns.')
  const { client, label } = await folderLabel(session, body.client_id, body.folder_key)
  const now = new Date()
  const row = await prisma.folderAccessGrant.upsert({
    where: { employeeId_clientId_folderKey: { employeeId: body.employee_id, clientId: client.id, folderKey: body.folder_key } },
    create: {
      organisationId: client.organisationId, employeeId: body.employee_id, clientId: client.id,
      folderKey: body.folder_key, folderLabel: label, status: 'approved', reason: 'Given by Admin',
      decidedByUserId: session.userId, decidedAt: now,
    },
    update: { folderLabel: label, status: 'approved', decidedByUserId: session.userId, decidedAt: now, decisionNote: null },
  })
  await writeAudit({ actorUserId: session.userId, action: 'folder_access.granted', entityType: 'FolderAccessGrant', entityId: row.id, after: { employee_id: body.employee_id, client: client.companyName, folder: label }, req })
  void notifyEmployee(body.employee_id, {
    type: 'folder_access.approved', module: 'document', title: 'Folder access given',
    body: `You can now open ${label} of ${client.companyName}.`, actionUrl: `/workstation/clients/${client.id}/documents`,
  }).catch(() => {})
  ok(res, (await toApi([row]))[0])
}))

// ── Admin decides / turns off ─────────────────────────────────────────────
async function decide(req: Parameters<typeof requireSession>[0], to: 'approved' | 'rejected' | 'revoked', allowedFrom: string[]) {
  const session = requireSession(req)
  requireAdmin(session)
  const { note } = parse(z.object({ note: z.string().trim().max(500).optional() }), req.body ?? {})
  const me = await prisma.user.findUnique({ where: { id: session.userId }, select: { organisationId: true } })
  const row = await prisma.folderAccessGrant.findFirst({
    where: { id: req.params.id, ...(me?.organisationId ? { organisationId: me.organisationId } : {}) },
  })
  if (!row) throw ApiError.notFound('Request not found.')
  if (!allowedFrom.includes(row.status)) {
    throw ApiError.conflict('wrong_state', `This request is already ${row.status}.`)
  }
  const updated = await prisma.folderAccessGrant.update({
    where: { id: row.id },
    data: { status: to, decidedByUserId: session.userId, decidedAt: new Date(), decisionNote: note || null },
  })
  await writeAudit({ actorUserId: session.userId, action: `folder_access.${to}`, entityType: 'FolderAccessGrant', entityId: row.id, before: { status: row.status }, after: { status: to, note: note || null }, req })
  const client = await prisma.client.findUnique({ where: { id: row.clientId }, select: { companyName: true } })
  const what = `${row.folderLabel} of ${client?.companyName ?? 'the client'}`
  const msg = {
    approved: { title: 'Folder access approved', body: `You can now open ${what}.` },
    rejected: { title: 'Folder access rejected', body: `Your request for ${what} was rejected${note ? `: ${note}` : '.'}` },
    revoked: { title: 'Folder access turned off', body: `Your access to ${what} was turned off.` },
  }[to]
  void notifyEmployee(row.employeeId, {
    type: `folder_access.${to}`, module: 'document', ...msg, actionUrl: `/workstation/clients/${row.clientId}/documents`,
  }).catch(() => {})
  return (await toApi([updated]))[0]
}

folderAccessRouter.post('/:id/approve', handler(async (req, res) => ok(res, await decide(req, 'approved', ['pending', 'rejected', 'revoked']))))
folderAccessRouter.post('/:id/reject', handler(async (req, res) => ok(res, await decide(req, 'rejected', ['pending']))))
folderAccessRouter.post('/:id/revoke', handler(async (req, res) => ok(res, await decide(req, 'revoked', ['approved']))))
