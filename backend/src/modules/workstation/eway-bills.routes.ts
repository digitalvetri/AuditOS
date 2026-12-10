/**
 * /api/eway-bills — firm-wide view of the SIMULATED e-way bill register.
 *
 * The per-client generate and list endpoints live on clientsRouter
 * (`/api/clients/:id/eway` and `/api/clients/:id/eway/generate`); this one
 * aggregates across every client the caller may see so the Workstation →
 * Other work → E-way bill generation page can show the firm-wide register
 * and let an admin generate for any client without first drilling into
 * them.
 *
 * SIMULATED, like the per-client route: the response carries the same
 * `is_simulated: true` flag and a notice string, because Audit OS has no
 * government e-way bill connectivity.
 */
import { Router } from 'express'
import { prisma, alive } from '../../lib/prisma.js'
import { handler, ok } from '../../lib/http.js'
import { requireSession } from '../../platform/auth.js'
import { clientScopeWhere, requireWorkstation } from '../../platform/workstation/scope.js'
import { employeeMap, ewayBillToApi } from '../../api/workstation.serialize.js'

export const ewayBillsRouter = Router()

// GET /api/eway-bills
// Optional query: client_id, status, limit (default 100, cap 500).
ewayBillsRouter.get('/', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.eway.read', 'workstation.eway.generate')

  const clientId = typeof req.query.client_id === 'string' ? req.query.client_id : null
  const status = typeof req.query.status === 'string' ? req.query.status : null
  const limitRaw = Number(req.query.limit ?? 100)
  const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 100

  const rows = await prisma.ewayBill.findMany({
    where: {
      ...alive,
      ...(await clientScopeWhere(session, scope)),
      ...(clientId ? { clientId } : {}),
      ...(status ? { status } : {}),
    },
    include: { client: { select: { id: true, companyName: true, clientCode: true } } },
    orderBy: { generatedAt: 'desc' },
    take: limit,
  })
  const m = await employeeMap(rows.map((r) => r.generatedByEmployeeId))

  ok(res, {
    items: rows.map((r) => ({
      ...ewayBillToApi(r, m),
      client_name: r.client?.companyName ?? null,
      client_code: r.client?.clientCode ?? null,
    })),
    count: rows.length,
    scope,
    connection: {
      status: 'simulated',
      is_simulated: true,
      notice: 'Simulated — Audit OS is not connected to the government e-way bill system. Numbers are generated locally.',
    },
  })
}))
