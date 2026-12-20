import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createApp } from '../../app.js'
import { hashPassword, signToken } from '../../platform/auth.js'
import { cleanRoleHiddenPages, effectiveGrants, loginPageAccess, pageModule, ROLE_SWITCHABLE_PAGE_KEYS } from '../../platform/pages.js'
import { prisma, uid } from '../../__tests__/helpers.js'
import { setupRoles } from '../../../prisma/setup-roles.js'

/**
 * Role-level page access: Settings → Roles & permissions → "Selected".
 * The role holds the module in full; the unticked pages (Role.hiddenPages)
 * are switched off for every login with the role, enforced exactly like a
 * page switched off on one employee. One login can get a page back.
 */
let server: Server
let base = ''
let orgId = ''
let wsId = ''

async function api(path: string, opts: { method?: string; cookie?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, body: json && typeof json === 'object' && 'data' in json ? json.data : json }
}

type Code = 'md' | 'hr_admin' | 'dept_manager' | 'employee' | 'intern'
async function staff(code: Code) {
  const r = await prisma.role.findUniqueOrThrow({ where: { code } })
  const emp = await prisma.employee.create({ data: { organisationId: orgId, employeeCode: uid('AO'), firstName: 'S', lastName: code, fullName: `S ${code}`, email: `${uid('s')}@x.local`, joiningDate: '2026-01-01', workScheduleId: wsId } })
  const u = await prisma.user.create({ data: { organisationId: orgId, email: emp.email, passwordHash: hashPassword('Old12345'), roleId: r.id, employeeId: emp.id } })
  return { emp, user: u, cookie: `ao_access=${signToken(u.id)}` }
}

const internRoleId = async () => (await prisma.role.findUniqueOrThrow({ where: { code: 'intern' } })).id
const internRow = async (cookie: string) =>
  (await api('/api/settings/role-modules', { cookie })).body.roles.find((r: { code: string }) => r.code === 'intern')

beforeAll(async () => {
  server = createApp().listen(0)
  await new Promise((r) => server.once('listening', r))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  orgId = (await prisma.organisation.create({ data: { id: uid('org'), name: 'Firm' } })).id
  wsId = (await prisma.workSchedule.create({ data: { id: uid('ws'), organisationId: orgId, name: 'Std', standardStart: '09:30', standardEnd: '18:30' } })).id
  await setupRoles(prisma, { force: true })
  await prisma.role.update({ where: { code: 'intern' }, data: { hiddenPages: [] } })
})
afterAll(async () => {
  await prisma.role.update({ where: { code: 'intern' }, data: { hiddenPages: [] } })
  server.close()
  await prisma.$disconnect()
})

describe('page → module', () => {
  it('places pages in their Roles-screen module and never offers Settings', () => {
    expect(pageModule('tasks')).toBe('workstation')
    expect(pageModule('clients')).toBe('workstation')
    expect(pageModule('ws_overview')).toBe('workstation')
    expect(pageModule('employees')).toBe('hrms')
    expect(pageModule('repotic')).toBe('tools')
    expect(ROLE_SWITCHABLE_PAGE_KEYS).not.toContain('settings')
    expect(cleanRoleHiddenPages(['settings', 'tasks', 'nope', 'tasks'])).toEqual(['tasks'])
  })

  it('combines role and login switches; a login can get a role-hidden page back', () => {
    expect(loginPageAccess({ roleCode: 'intern', roleHidden: ['tasks', 'leads'], userHidden: ['tally_export'], userExtra: ['leads'] }).hidden)
      .toEqual(['tasks', 'tally_export'])
  })
})

describe('access template pages', () => {
  it('replace the role pages while the login holds the template role, then the login adjusts them', () => {
    const template = { roleCode: 'intern', pages: ['ws_overview', 'tasks', 'gst_filing', 'employees'] }
    const a = loginPageAccess({ roleCode: 'intern', roleHidden: ['tasks'], template, userHidden: [], userExtra: [] })
    expect(a.hidden).not.toContain('tasks')
    expect(a.hidden).toContain('leads')
    expect(a.hidden).not.toContain('settings')
    // A page the template lists beyond the role is switched on.
    expect(a.extra).toContain('employees')
    const b = loginPageAccess({ roleCode: 'intern', roleHidden: [], template, userHidden: ['gst_filing'], userExtra: ['leads'] })
    expect(b.hidden).toContain('gst_filing')
    expect(b.hidden).not.toContain('leads')
    // Another role ignores it.
    expect(loginPageAccess({ roleCode: 'employee', roleHidden: [], template, userHidden: [], userExtra: [] }).hidden).toEqual([])
  })
})

describe('a page switched off keeps codes a page still on needs', () => {
  it('Compliance calendar off leaves IT returns and the MCA forms their compliance codes', () => {
    const grants = [{ permission: 'workstation.compliance.read' }, { permission: 'workstation.compliance.manage' }]
    expect(effectiveGrants(grants, ['compliance_calendar'])).toEqual(grants)
    expect(effectiveGrants(grants, ['compliance_calendar', 'it_filing', 'mca_llp', 'mca_company'])).toEqual([])
  })
})

describe('Selected on the Roles screen', () => {
  it('switches the unticked pages off for every Intern, and Full access clears them', async () => {
    const admin = await staff('hr_admin')
    const intern = await staff('intern')
    const roleId = await internRoleId()

    const before = await api('/api/settings/role-modules', { cookie: admin.cookie })
    expect(before.status).toBe(200)
    expect(before.body.pages.workstation).toContain('tasks')
    expect(before.body.pages.workstation).not.toContain('employees')
    expect((await internRow(admin.cookie)).modules.workstation).toBe('full')

    const put = await api(`/api/settings/roles/${roleId}/modules/workstation/pages`, {
      method: 'PUT', cookie: admin.cookie, body: { hidden_pages: ['leads', 'tds_filing'] },
    })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    const row = await internRow(admin.cookie)
    expect(row.modules.workstation).toBe('selected')
    expect(row.hidden_pages).toEqual(['leads', 'tds_filing'])

    // The Intern's session: pages off, their families gone, their API refused.
    const me = await api('/api/auth/me', { cookie: intern.cookie })
    expect(me.body.hidden_pages).toEqual(expect.arrayContaining(['leads', 'tds_filing']))
    expect(me.body.grants.some((g: { permission: string }) => g.permission.startsWith('workstation.lead.'))).toBe(false)
    expect(me.body.grants.some((g: { permission: string }) => g.permission === 'workstation.task.read')).toBe(true)
    expect((await api('/api/tds/overview', { cookie: intern.cookie })).status).toBe(403)

    // Every other module keeps its own pages when this one is saved.
    await prisma.role.update({ where: { id: roleId }, data: { hiddenPages: ['leads', 'tds_filing', 'repotic'] } })
    await api(`/api/settings/roles/${roleId}/modules/workstation/pages`, {
      method: 'PUT', cookie: admin.cookie, body: { hidden_pages: ['leads'] },
    })
    expect((await internRow(admin.cookie)).hidden_pages).toEqual(['leads', 'repotic'])

    // Full access on the module drops its switched-off pages only.
    const full = await api(`/api/settings/roles/${roleId}/modules/workstation`, { method: 'PUT', cookie: admin.cookie, body: { access: 'full' } })
    expect(full.status).toBe(200)
    const after = await internRow(admin.cookie)
    expect(after.modules.workstation).toBe('full')
    expect(after.hidden_pages).toEqual(['repotic'])
    await prisma.role.update({ where: { id: roleId }, data: { hiddenPages: [] } })
  })

  it('lets one Intern have a role-hidden page back from their Page access', async () => {
    const admin = await staff('hr_admin')
    const intern = await staff('intern')
    const roleId = await internRoleId()
    await api(`/api/settings/roles/${roleId}/modules/workstation/pages`, {
      method: 'PUT', cookie: admin.cookie, body: { hidden_pages: ['leads'] },
    })
    const pa = await api(`/api/employees/${intern.emp.id}/page-access`, { cookie: admin.cookie })
    expect(pa.body.role_hidden_pages).toEqual(['leads'])

    const put = await api(`/api/employees/${intern.emp.id}/page-access`, {
      method: 'PUT', cookie: admin.cookie, body: { hidden_pages: [], extra_pages: ['leads'] },
    })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    const me = await api('/api/auth/me', { cookie: intern.cookie })
    expect(me.body.hidden_pages).not.toContain('leads')
    expect(me.body.grants.some((g: { permission: string }) => g.permission === 'workstation.lead.read')).toBe(true)
    await prisma.role.update({ where: { id: roleId }, data: { hiddenPages: [] } })
  })

  it('refuses another module’s pages, every page unticked, and a module the role does not hold', async () => {
    const admin = await staff('hr_admin')
    const roleId = await internRoleId()
    const url = `/api/settings/roles/${roleId}/modules/workstation/pages`
    expect((await api(url, { method: 'PUT', cookie: admin.cookie, body: { hidden_pages: ['employees'] } })).status).toBe(400)
    expect((await api(url, { method: 'PUT', cookie: admin.cookie, body: { hidden_pages: ['settings'] } })).status).toBe(400)
    const all = (await api('/api/settings/role-modules', { cookie: admin.cookie })).body.pages.workstation
    expect((await api(url, { method: 'PUT', cookie: admin.cookie, body: { hidden_pages: all } })).status).toBe(400)
    // Intern does not hold HRMS: no pages to choose until it has Full access.
    const hrms = await api(`/api/settings/roles/${roleId}/modules/hrms/pages`, { method: 'PUT', cookie: admin.cookie, body: { hidden_pages: ['leave'] } })
    expect(hrms.status).toBe(409)
  })

  it('is Admin only', async () => {
    const intern = await staff('intern')
    const roleId = await internRoleId()
    const r = await api(`/api/settings/roles/${roleId}/modules/workstation/pages`, {
      method: 'PUT', cookie: intern.cookie, body: { hidden_pages: ['leads'] },
    })
    expect(r.status).toBe(403)
  })
})
