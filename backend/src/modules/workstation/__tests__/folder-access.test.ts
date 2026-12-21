import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createApp } from '../../../app.js'
import { signToken } from '../../../platform/auth.js'
import { prisma, uid } from '../../../__tests__/helpers.js'
import { setupRoles } from '../../../../prisma/setup-roles.js'

/**
 * Intern folder access: every folder of a client's Documents is locked for
 * an Intern until an Admin approves their request for that client + folder;
 * an Admin can turn it off again. Other roles are not affected.
 */
let server: Server
let base = ''
let orgId = ''
let wsId = ''

async function api(path: string, cookie: string, opts: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, body: json && typeof json === 'object' && 'data' in json ? json.data : json }
}

async function staff(code: 'hr_admin' | 'employee' | 'intern') {
  const r = await prisma.role.findUniqueOrThrow({ where: { code } })
  const emp = await prisma.employee.create({ data: { organisationId: orgId, employeeCode: uid('FA'), firstName: 'F', lastName: code, fullName: uid(`F ${code}`), email: `${uid('fa')}@x.local`, joiningDate: '2026-01-01', workScheduleId: wsId } })
  const u = await prisma.user.create({ data: { organisationId: orgId, email: emp.email, passwordHash: 'x', roleId: r.id, employeeId: emp.id } })
  return { emp, cookie: `ao_access=${signToken(u.id)}` }
}

beforeAll(async () => {
  server = createApp().listen(0)
  await new Promise((r) => server.once('listening', r))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  await setupRoles(prisma, { force: true })
  await prisma.role.update({ where: { code: 'intern' }, data: { hiddenPages: [] } })
  orgId = (await prisma.organisation.create({ data: { id: uid('org'), name: 'Firm' } })).id
  wsId = (await prisma.workSchedule.create({ data: { id: uid('ws'), organisationId: orgId, name: 'Std', standardStart: '09:30', standardEnd: '18:30' } })).id
})
afterAll(async () => { server.close(); await prisma.$disconnect() })

describe('intern folder access', () => {
  it('locks every folder for an intern until an Admin approves, and turns it off again', async () => {
    const admin = await staff('hr_admin')
    const intern = await staff('intern')
    const associate = await staff('employee')
    const client = await prisma.client.create({
      data: {
        organisationId: orgId, clientCode: uid('FC'), companyName: uid('Folder Client'), contactPerson: 'C', contactNumber: '9999999999',
        email: `${uid('c')}@client.test`, accountManagerId: intern.emp.id, status: 'active', onboardingDate: '2026-01-01',
      },
    })
    const cat = await prisma.documentCategory.create({ data: { organisationId: orgId, code: uid('cat'), name: 'Working papers' } })
    const doc = await prisma.clientDocument.create({ data: { clientId: client.id, categoryId: cat.id, name: 'Bank statement' } })
    const ver = await prisma.clientDocumentVersion.create({ data: { documentId: doc.id, version: 1, fileKey: 'x/y.pdf', uploadedBy: 'test', mimeType: 'application/pdf', originalName: 'y.pdf' } })
    const key = `uploads:${cat.code}`
    const folders = (c: string) => api(`/api/clients/${client.id}/document-folders`, c)
    const open = (c: string) => api(`/api/clients/${client.id}/document-folders/open?source=upload&ref=${ver.id}`, c)

    // Locked: no items, no upload, cannot open.
    const locked = await folders(intern.cookie)
    expect(locked.status, JSON.stringify(locked.body)).toBe(200)
    const f = locked.body.folders.find((x: { key: string }) => x.key === key)
    expect(f).toMatchObject({ locked: true, access: null, count: 0, can_upload: false, items: [] })
    expect((await open(intern.cookie)).status).toBe(403)

    // Not an intern: unaffected.
    const adminView = (await folders(admin.cookie)).body.folders.find((x: { key: string }) => x.key === key)
    expect(adminView).toMatchObject({ locked: false, count: 1 })

    // Request → pending; a second request is refused; only interns request.
    const reqd = await api('/api/folder-access/request', intern.cookie, { method: 'POST', body: { client_id: client.id, folder_key: key, reason: 'Bank reconciliation' } })
    expect(reqd.status, JSON.stringify(reqd.body)).toBe(200)
    expect(reqd.body, JSON.stringify(reqd.body)).toMatchObject({ status: 'pending', folder_label: 'Working papers Documents' })
    expect((await api('/api/folder-access/request', intern.cookie, { method: 'POST', body: { client_id: client.id, folder_key: key, reason: 'again' } })).status).toBe(409)
    expect((await api('/api/folder-access/request', associate.cookie, { method: 'POST', body: { client_id: client.id, folder_key: key, reason: 'please' } })).status).toBe(400)
    expect((await folders(intern.cookie)).body.folders.find((x: { key: string }) => x.key === key)).toMatchObject({ locked: true, access: 'pending' })

    // Only an Admin sees and decides.
    expect((await api('/api/folder-access', intern.cookie)).status).toBe(403)
    expect((await api(`/api/folder-access/${reqd.body.id}/approve`, intern.cookie, { method: 'POST' })).status).toBe(403)
    const list = await api('/api/folder-access?status=pending', admin.cookie)
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(reqd.body.id)

    // Approved → open.
    expect((await api(`/api/folder-access/${reqd.body.id}/approve`, admin.cookie, { method: 'POST' })).body.status).toBe('approved')
    expect((await folders(intern.cookie)).body.folders.find((x: { key: string }) => x.key === key)).toMatchObject({ locked: false, count: 1 })
    expect((await open(intern.cookie)).status).toBe(200)

    // Turned off → locked again.
    expect((await api(`/api/folder-access/${reqd.body.id}/revoke`, admin.cookie, { method: 'POST' })).body.status).toBe('revoked')
    expect((await folders(intern.cookie)).body.folders.find((x: { key: string }) => x.key === key)).toMatchObject({ locked: true, access: 'revoked' })
    expect((await open(intern.cookie)).status).toBe(403)

    // Admin can give access directly, only to interns.
    expect((await api('/api/folder-access/grant', admin.cookie, { method: 'POST', body: { employee_id: associate.emp.id, client_id: client.id, folder_key: key } })).status).toBe(400)
    expect((await api('/api/folder-access/grant', admin.cookie, { method: 'POST', body: { employee_id: intern.emp.id, client_id: client.id, folder_key: key } })).body.status).toBe('approved')
    expect((await open(intern.cookie)).status).toBe(200)
  })
})
