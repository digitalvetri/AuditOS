import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createApp } from '../../app.js'
import { hashPassword, signToken } from '../../platform/auth.js'
import { prisma, uid } from '../../__tests__/helpers.js'
import { setupRoles } from '../../../prisma/setup-roles.js'

/**
 * Access templates (Settings → Access templates): named page sets for
 * Intern logins, chosen when the intern is added or later on their Page
 * access tab. A template replaces the role's pages as the starting set.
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
const cookieFor = (userId: string) => `ao_access=${signToken(userId)}`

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
afterAll(async () => { server.close(); await prisma.$disconnect() })

describe('Settings → Access templates', () => {
  it('adds, lists, edits and deletes a template; names are unique; Settings is refused', async () => {
    const admin = await staff('hr_admin')
    const name = uid('GST intern')
    const add = await api('/api/settings/access-templates', {
      method: 'POST', cookie: admin.cookie, body: { name, pages: ['tasks', 'ws_overview', 'gst_filing', 'tasks'] },
    })
    expect(add.status, JSON.stringify(add.body)).toBe(200)
    expect(add.body).toMatchObject({ name, role_code: 'intern', pages: ['ws_overview', 'tasks', 'gst_filing'] })

    const list = await api('/api/settings/access-templates?role=intern', { cookie: admin.cookie })
    expect(list.status).toBe(200)
    expect(list.body.switchable_pages).not.toContain('settings')
    expect(list.body.templates.find((t: { id: string }) => t.id === add.body.id)).toMatchObject({ login_count: 0 })

    expect((await api('/api/settings/access-templates', { method: 'POST', cookie: admin.cookie, body: { name: name.toUpperCase(), pages: ['tasks'] } })).status).toBe(409)
    expect((await api('/api/settings/access-templates', { method: 'POST', cookie: admin.cookie, body: { name: uid('x'), pages: ['settings'] } })).status).toBe(400)
    expect((await api('/api/settings/access-templates', { method: 'POST', cookie: admin.cookie, body: { name: uid('x'), pages: [] } })).status).toBe(400)
    expect((await api('/api/settings/access-templates?role=employee', { cookie: admin.cookie })).status).toBe(400)

    const edit = await api(`/api/settings/access-templates/${add.body.id}`, {
      method: 'PUT', cookie: admin.cookie, body: { name, pages: ['tasks'] },
    })
    expect(edit.body.pages).toEqual(['tasks'])
    expect((await api(`/api/settings/access-templates/${add.body.id}`, { method: 'DELETE', cookie: admin.cookie })).status).toBe(200)
  })

  it('is Admin only', async () => {
    const intern = await staff('intern')
    expect((await api('/api/settings/access-templates', { cookie: intern.cookie })).status).toBe(403)
  })
})

describe('an intern on a template', () => {
  it('is put on it when added, opens its pages, and follows edits to it', async () => {
    const admin = await staff('hr_admin')
    const t = (await api('/api/settings/access-templates', {
      method: 'POST', cookie: admin.cookie, body: { name: uid('Audit intern'), pages: ['ws_overview', 'tasks', 'audit_section', 'clients'] },
    })).body
    const created = await api('/api/employees', {
      method: 'POST', cookie: admin.cookie,
      body: { first_name: 'New', last_name: 'Intern', email: `${uid('ni')}@x.local`, role_code: 'intern', access_template_id: t.id },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const login = await prisma.user.findFirstOrThrow({ where: { employeeId: created.body.employee.id } })
    expect(login.accessTemplateId).toBe(t.id)

    const me = await api('/api/auth/me', { cookie: cookieFor(login.id) })
    expect(me.body.hidden_pages).toEqual(expect.arrayContaining(['leads', 'gst_filing', 'tds_filing']))
    expect(me.body.hidden_pages).not.toContain('tasks')
    expect(me.body.hidden_pages).not.toContain('audit_section')
    expect((await api('/api/tds/overview', { cookie: cookieFor(login.id) })).status).toBe(403)

    // Editing the template moves every intern on it.
    await api(`/api/settings/access-templates/${t.id}`, { method: 'PUT', cookie: admin.cookie, body: { name: t.name, pages: [...t.pages, 'tds_filing'] } })
    expect((await api('/api/auth/me', { cookie: cookieFor(login.id) })).body.hidden_pages).not.toContain('tds_filing')
    const list = await api('/api/settings/access-templates', { cookie: admin.cookie })
    expect(list.body.templates.find((x: { id: string }) => x.id === t.id).login_count).toBe(1)

    // Deleting it returns the intern to the role's pages.
    await api(`/api/settings/access-templates/${t.id}`, { method: 'DELETE', cookie: admin.cookie })
    expect((await prisma.user.findUniqueOrThrow({ where: { id: login.id } })).accessTemplateId).toBeNull()
    expect((await api('/api/auth/me', { cookie: cookieFor(login.id) })).body.hidden_pages).toEqual([])
  })

  it('refuses a template for a role it is not for', async () => {
    const admin = await staff('hr_admin')
    const t = (await api('/api/settings/access-templates', {
      method: 'POST', cookie: admin.cookie, body: { name: uid('T'), pages: ['tasks'] },
    })).body
    const r = await api('/api/employees', {
      method: 'POST', cookie: admin.cookie,
      body: { first_name: 'A', last_name: 'B', email: `${uid('a')}@x.local`, role_code: 'employee', access_template_id: t.id },
    })
    expect(r.status).toBe(400)
  })

  it('is changed later on the Page access tab, with personal switches on top; a role change leaves it', async () => {
    const admin = await staff('hr_admin')
    const intern = await staff('intern')
    const gst = (await api('/api/settings/access-templates', { method: 'POST', cookie: admin.cookie, body: { name: uid('GST'), pages: ['ws_overview', 'tasks', 'gst_filing'] } })).body
    const audit = (await api('/api/settings/access-templates', { method: 'POST', cookie: admin.cookie, body: { name: uid('Audit'), pages: ['ws_overview', 'tasks', 'audit_section'] } })).body

    const get = await api(`/api/employees/${intern.emp.id}/page-access`, { cookie: admin.cookie })
    expect(get.body.access_template).toBeNull()
    expect(get.body.templates.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([gst.id, audit.id]))

    const put = await api(`/api/employees/${intern.emp.id}/page-access`, {
      method: 'PUT', cookie: admin.cookie, body: { access_template_id: gst.id, hidden_pages: [], extra_pages: ['tds_filing'] },
    })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    expect(put.body.access_template).toMatchObject({ id: gst.id })
    let me = await api('/api/auth/me', { cookie: intern.cookie })
    expect(me.body.hidden_pages).not.toContain('gst_filing')
    expect(me.body.hidden_pages).not.toContain('tds_filing')
    expect(me.body.hidden_pages).toContain('audit_section')

    await api(`/api/employees/${intern.emp.id}/page-access`, {
      method: 'PUT', cookie: admin.cookie, body: { access_template_id: audit.id, hidden_pages: [], extra_pages: [] },
    })
    me = await api('/api/auth/me', { cookie: intern.cookie })
    expect(me.body.hidden_pages).toContain('gst_filing')
    expect(me.body.hidden_pages).not.toContain('audit_section')

    const assocRole = await prisma.role.findUniqueOrThrow({ where: { code: 'employee' } })
    expect((await api(`/api/employees/${intern.emp.id}/role`, { method: 'PUT', cookie: admin.cookie, body: { role_id: assocRole.id } })).status).toBe(200)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: intern.user.id } })).accessTemplateId).toBeNull()
  })
})
