import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../../app.js'
import { signToken } from '../../../platform/auth.js'
import { setupRoles } from '../../../../prisma/setup-roles.js'
import { istToday } from '../../../lib/dates.js'
import { prisma, uid } from '../../../__tests__/helpers.js'
import { dataReminderBody, ensurePeriodJobs, generateGstFilingJobs, markDataFromPortal, previousPeriod, refreshClientGst, syncGstEnrolment } from '../filing.js'
import { assertGstr1Transition, assertGstr3bTransition, toPaise } from '../validate.js'
import { computeUpcoming, sendGstReminders } from '../reminders.js'
import { gstRows } from '../../compliance/merge.js'

let orgId = ''
let serviceId = ''
let empId = ''

beforeAll(async () => {
  orgId = (await prisma.organisation.findFirst({ where: { deletedAt: null } }))?.id
    ?? (await prisma.organisation.create({ data: { id: uid('org'), name: 'GST filing firm' } })).id
  serviceId = (await prisma.service.findFirst({ where: { code: 'GST_FILING' } }))?.id
    ?? (await prisma.service.create({ data: { organisationId: orgId, code: 'GST_FILING', name: 'GST Filing' } })).id
  const ws = (await prisma.workSchedule.findFirst())?.id
    ?? (await prisma.workSchedule.create({ data: { organisationId: orgId, name: 'Std', standardStart: '09:30', standardEnd: '18:30' } })).id
  empId = (await prisma.employee.create({
    data: { organisationId: orgId, employeeCode: uid('E'), firstName: 'Gst', lastName: 'Staff', fullName: uid('Gst Staff'), email: `${uid('g')}@x.local`, joiningDate: '2026-01-01', workScheduleId: ws },
  })).id
  if (!await prisma.documentCategory.findFirst({ where: { code: 'gst' } })) {
    await prisma.documentCategory.create({ data: { organisationId: orgId, code: 'gst', name: 'GST' } })
  }
})

/** A client, optionally with the GST Filing service. */
export async function gstClient(opts: { gstin?: string | null; withService?: boolean; serviceStatus?: string; frequency?: 'monthly' | 'quarterly' } = {}) {
  const code = uid('GF')
  const client = await prisma.client.create({
    data: {
      organisationId: orgId, clientCode: code, companyName: code, contactPerson: 'C', contactNumber: '9999999999',
      email: `${code.toLowerCase()}@client.test`, accountManagerId: empId, status: 'active', onboardingDate: '2026-01-01',
      gstin: opts.gstin === undefined ? '27AAPFU0939F1ZV' : opts.gstin,
    },
  })
  if (opts.withService !== false) {
    await prisma.clientService.create({
      data: { clientId: client.id, serviceId, assignedEmployeeId: empId, status: opts.serviceStatus ?? 'not_started' },
    })
  }
  if (opts.frequency === 'quarterly') {
    await syncGstEnrolment(prisma, { clientId: client.id })
    await prisma.gstProfile.updateMany({ where: { clientId: client.id }, data: { filingFrequency: 'quarterly' } })
  }
  return client
}

/** This month: its GSTR-1 falls due on the 11th of next month, always after today. */
const futurePeriod = () => istToday().slice(0, 7)
const futureName = () => `GST data — ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(futurePeriod().slice(5, 7)) - 1]} ${futurePeriod().slice(0, 4)}`

describe('previousPeriod', () => {
  it('is the month before, across a year boundary', () => {
    expect(previousPeriod('2026-11-16')).toBe('2026-10')
    expect(previousPeriod('2027-01-01')).toBe('2026-12')
  })
})

describe('syncGstEnrolment', () => {
  it('enrols a GST Filing client with a GSTIN, assigned to the service staff', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    expect(p).toMatchObject({ gstin: '27AAPFU0939F1ZV', assignedEmployeeId: empId, active: true, filingFrequency: 'monthly' })
  })
  it('does not enrol without a GSTIN, without the service, or when on hold', async () => {
    const a = await gstClient({ gstin: null })
    const b = await gstClient({ withService: false })
    const h = await gstClient({ serviceStatus: 'on_hold' })
    for (const c of [a, b, h]) await syncGstEnrolment(prisma, { clientId: c.id })
    expect(await prisma.gstProfile.count({ where: { clientId: { in: [a.id, b.id, h.id] } } })).toBe(0)
  })
  it('deactivates the profile when the service is removed, and keeps past periods', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    await ensurePeriodJobs(prisma, p.id, '2026-09')
    await prisma.clientService.updateMany({ where: { clientId: c.id }, data: { deletedAt: new Date() } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).active).toBe(false)
    expect(await prisma.gstCompliancePeriod.count({ where: { gstProfileId: p.id } })).toBe(1)
  })
  it('deactivates when the service goes on hold', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    await prisma.clientService.updateMany({ where: { clientId: c.id }, data: { status: 'on_hold' } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).active).toBe(false)
  })
  it('deactivates when the client GSTIN is cleared', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    await prisma.client.update({ where: { id: c.id }, data: { gstin: null } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).active).toBe(false)
  })
  it('reactivates with the new service assignee', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    await prisma.clientService.updateMany({ where: { clientId: c.id }, data: { deletedAt: new Date() } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    const ws = (await prisma.workSchedule.findFirstOrThrow()).id
    const other = await prisma.employee.create({
      data: { organisationId: orgId, employeeCode: uid('E'), firstName: 'Gst', lastName: 'Other', fullName: uid('Gst Other'), email: `${uid('g')}@x.local`, joiningDate: '2026-01-01', workScheduleId: ws },
    })
    await prisma.clientService.create({ data: { clientId: c.id, serviceId, assignedEmployeeId: other.id, status: 'not_started' } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect(await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).toMatchObject({ active: true, assignedEmployeeId: other.id })
  })
  it('takes the assignee from the newest active service row', async () => {
    const ws = (await prisma.workSchedule.findFirstOrThrow()).id
    const mk = async (n: string) => (await prisma.employee.create({
      data: { organisationId: orgId, employeeCode: uid('E'), firstName: 'Gst', lastName: n, fullName: uid(`Gst ${n}`), email: `${uid('g')}@x.local`, joiningDate: '2026-01-01', workScheduleId: ws },
    })).id
    const [older, newer, done] = [await mk('Older'), await mk('Newer'), await mk('Done')]
    const c = await gstClient({ withService: false })
    await prisma.clientService.create({ data: { clientId: c.id, serviceId, assignedEmployeeId: older, status: 'not_started', createdAt: new Date('2026-01-01T00:00:00Z') } })
    await prisma.clientService.create({ data: { clientId: c.id, serviceId, assignedEmployeeId: newer, status: 'in_progress', createdAt: new Date('2026-02-01T00:00:00Z') } })
    await prisma.clientService.create({ data: { clientId: c.id, serviceId, assignedEmployeeId: done, status: 'completed', createdAt: new Date('2026-03-01T00:00:00Z') } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).assignedEmployeeId).toBe(newer)
  })
  it('leaves a hand-added GST profile alone when the client has no GST Filing service', async () => {
    const c = await gstClient({ withService: false })
    await prisma.gstProfile.create({ data: { clientId: c.id, gstin: '27AAPFU0939F1ZV', assignedEmployeeId: empId, active: true } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    await syncGstEnrolment(prisma)
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).active).toBe(true)
  })
  it('does not mass-deactivate when the GST_FILING service is soft-deleted', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    await prisma.service.update({ where: { id: serviceId }, data: { deletedAt: new Date() } })
    try {
      expect(await syncGstEnrolment(prisma)).toEqual({ enrolled: 0, deactivated: 0 })
      expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).active).toBe(true)
    } finally {
      await prisma.service.update({ where: { id: serviceId }, data: { deletedAt: null } })
    }
  })
})

describe('ensurePeriodJobs / generateGstFilingJobs', () => {
  it('creates one GSTR-1 and one GSTR-3B with due dates, and is idempotent', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const first = await ensurePeriodJobs(prisma, p.id, '2026-10')
    const again = await ensurePeriodJobs(prisma, p.id, '2026-10')
    expect(first.created).toBe(2)
    expect(again.created).toBe(0)
    const filings = await prisma.gstFiling.findMany({ where: { gstProfileId: p.id, period: '2026-10' }, orderBy: { returnType: 'asc' } })
    expect(filings.map((f) => [f.returnType, f.status])).toEqual([['GSTR-1', 'pending'], ['GSTR-3B', 'pending']])
    expect(filings.every((f) => f.dueDate?.startsWith('2026-11-'))).toBe(true)
    const period = await prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: first.periodId! } })
    expect(period.dataStatus).toBe('pending')
  })
  it('opens a portal data request for a period whose GSTR-1 is still to come', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const { periodId } = await ensurePeriodJobs(prisma, p.id, futurePeriod())
    const period = await prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: periodId! } })
    const doc = await prisma.clientDocument.findUniqueOrThrow({ where: { id: period.dataRequestDocId! } })
    expect(doc).toMatchObject({ clientId: c.id, status: 'requested', name: futureName() })
  })
  it('opens no data request once the period\'s GSTR-1 due date has passed', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const { periodId } = await ensurePeriodJobs(prisma, p.id, '2026-01')
    expect((await prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: periodId! } })).dataRequestDocId).toBeNull()
    expect(await prisma.clientDocument.count({ where: { clientId: c.id } })).toBe(0)
  })
  it('gives a quarterly filer jobs only for a quarter-end month', async () => {
    const c = await gstClient({ frequency: 'quarterly' })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    expect((await ensurePeriodJobs(prisma, p.id, '2026-10')).created).toBe(0)
    expect((await ensurePeriodJobs(prisma, p.id, '2026-09')).created).toBe(2)
  })
  it('gives a composition dealer nothing', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    await prisma.gstProfile.updateMany({ where: { clientId: c.id }, data: { registrationType: 'composition' } })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    expect((await ensurePeriodJobs(prisma, p.id, '2026-10')).created).toBe(0)
  })
  it('creates exactly one data-request document across repeated runs', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    await ensurePeriodJobs(prisma, p.id, futurePeriod())
    await ensurePeriodJobs(prisma, p.id, futurePeriod())
    expect(await prisma.clientDocument.count({ where: { clientId: c.id, name: futureName() } })).toBe(1)
  })
  it('refreshClientGst enrols the client and creates last month\'s two filings', async () => {
    const c = await gstClient()
    await refreshClientGst(prisma, c.id, null)
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    expect(p.active).toBe(true)
    expect(await prisma.gstFiling.count({ where: { gstProfileId: p.id, period: previousPeriod(istToday()) } })).toBe(2)
  })
  it('the daily run enrols and generates last month for every GST Filing client', async () => {
    const c = await gstClient()
    const r = await generateGstFilingJobs(prisma, '2026-11-01')
    expect(r.filings).toBeGreaterThanOrEqual(2)
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    expect(await prisma.gstFiling.count({ where: { gstProfileId: p.id, period: '2026-10' } })).toBe(2)
  })
})

let server: Server
let base = ''
let cookie = ''
export async function api(path: string, opts: { method?: string; body?: unknown } = {}) {
  const r = await fetch(`${base}${path}`, { method: opts.method ?? 'GET', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined })
  const t = await r.text()
  const j = t ? JSON.parse(t) : null
  return { status: r.status, body: j && typeof j === 'object' && 'data' in j ? j.data : j }
}
beforeAll(async () => {
  server = createApp().listen(0)
  await new Promise((r) => server.once('listening', r))
  const a = server.address()
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`
  await setupRoles(prisma, { force: true })
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'md' } })
  const u = await prisma.user.create({ data: { organisationId: orgId, email: `${uid('md')}@x.local`, passwordHash: 'x', roleId: role.id, employeeId: empId } })
  cookie = `ao_access=${signToken(u.id)}`
})
afterAll(() => server?.close())

describe('adding the GST Filing service through the API', () => {
  it('enrols the client and opens last month at once', async () => {
    const c = await gstClient({ withService: false })
    const r = await api(`/api/clients/${c.id}/services`, { method: 'POST', body: { service_id: serviceId, assigned_employee_id: empId } })
    expect(r.status).toBe(201)
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    expect(await prisma.gstFiling.count({ where: { gstProfileId: p.id } })).toBe(2)
  })
})

describe('Start → Finish', () => {
  it('records a return as filed straight from preparation', () => {
    expect(() => assertGstr1Transition('in_preparation', 'filed')).not.toThrow()
    expect(() => assertGstr3bTransition('preparation', 'filed')).not.toThrow()
  })
  it('lets a legacy 3B in data preparation be filed', () => {
    expect(() => assertGstr3bTransition('data_preparation', 'filed')).not.toThrow()
    expect(() => assertGstr3bTransition('in_preparation', 'filed')).not.toThrow()
  })
  it('reads Indian-format amounts', () => {
    expect(toPaise('1,50,000.50', 'x')).toBe(15000050n)
    expect(toPaise(' 1 200 ', 'x')).toBe(120000n)
  })
  it('still refuses filing a return nobody started', () => {
    expect(() => assertGstr1Transition('pending', 'filed')).toThrow()
    expect(() => assertGstr3bTransition('pending', 'filed')).toThrow()
  })
})

describe('data received', () => {
  async function openPeriod() {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const { periodId } = await ensurePeriodJobs(prisma, p.id, futurePeriod())
    return prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: periodId! } })
  }
  it('staff tick and untick', async () => {
    const period = await openPeriod()
    expect((await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: true } })).status).toBe(200)
    expect(await prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: period.id } })).toMatchObject({ dataStatus: 'received' })
    await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: false } })
    expect(await prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: period.id } })).toMatchObject({ dataStatus: 'pending', dataReceivedAt: null })
  })
  it('a portal upload to the request marks it received', async () => {
    const period = await openPeriod()
    expect(await markDataFromPortal(prisma, period.dataRequestDocId!)).toBe(true)
    expect(await prisma.gstCompliancePeriod.findUniqueOrThrow({ where: { id: period.id } })).toMatchObject({ dataStatus: 'received', dataReceivedBy: 'portal' })
    expect(await markDataFromPortal(prisma, 'not-a-gst-request')).toBe(false)
  })
  it('ticking received withdraws the untouched portal request; unticking restores it', async () => {
    const period = await openPeriod()
    const doc = () => prisma.clientDocument.findUniqueOrThrow({ where: { id: period.dataRequestDocId! } })
    await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: true } })
    expect((await doc()).deletedAt).not.toBeNull()
    await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: false } })
    expect((await doc()).deletedAt).toBeNull()
  })
  it('never touches a request the client already uploaded to', async () => {
    const period = await openPeriod()
    await prisma.clientDocument.update({ where: { id: period.dataRequestDocId! }, data: { currentVersion: 1, status: 'uploaded' } })
    await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: true } })
    expect((await prisma.clientDocument.findUniqueOrThrow({ where: { id: period.dataRequestDocId! } })).deletedAt).toBeNull()
  })
  it('does not restore a request someone else deleted', async () => {
    const period = await openPeriod()
    await prisma.clientDocument.update({ where: { id: period.dataRequestDocId! }, data: { deletedAt: new Date('2026-01-01T00:00:00Z') } })
    await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: true } })
    await api(`/api/gst/periods/${period.id}/data`, { method: 'POST', body: { received: false } })
    expect((await prisma.clientDocument.findUniqueOrThrow({ where: { id: period.dataRequestDocId! } })).deletedAt).not.toBeNull()
  })
  it('remind refuses an empty list', async () => {
    expect((await api('/api/gst/filing/remind', { method: 'POST', body: { period_ids: [] } })).status).toBe(400)
  })
  it('remind takes at most 50 clients at a time', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`)
    const r = await api('/api/gst/filing/remind', { method: 'POST', body: { period_ids: ids } })
    expect(r.status).toBe(400)
    expect(JSON.stringify(r.body)).toContain('between 1 and 50')
  })
  it('stores the acknowledgement in GST Returns, links it to the return, and opens it', async () => {
    const period = await openPeriod()
    expect((await api(`/api/gst/periods/${period.id}/stages/gstr1/ack`)).status).toBe(404)
    const send = async (name: string) => {
      const form = new FormData()
      form.append('file', new Blob([Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')], { type: 'application/pdf' }), name)
      const r = await fetch(`${base}/api/gst/periods/${period.id}/stages/gstr1/ack`, { method: 'POST', headers: { Cookie: cookie }, body: form })
      return { status: r.status, body: ((await r.json()) as { data: { document_id: string; version: number } }).data }
    }
    const up = await send('ack.pdf')
    expect(up.status, JSON.stringify(up.body)).toBe(201)
    const filing = await prisma.gstFiling.findFirstOrThrow({ where: { compliancePeriodId: period.id, returnType: 'GSTR-1' } })
    expect(filing.ackDocumentId).toBe(up.body.document_id)
    const doc = await prisma.clientDocument.findUniqueOrThrow({ where: { id: up.body.document_id }, include: { category: true } })
    expect(doc.category.name).toBe('GST Returns')
    // Again: a new version of the same document.
    const again = await send('ack-2.pdf')
    expect(again.body).toMatchObject({ document_id: up.body.document_id, version: 2 })
    const link = await api(`/api/gst/periods/${period.id}/stages/gstr1/ack`)
    expect(link.status).toBe(200)
    expect(link.body.url).toContain('/api/workstation-documents/')
    const opened = await fetch(`${base}${new URL(link.body.url, base).pathname}${new URL(link.body.url, base).search}`)
    expect(opened.status).toBe(200)
    const board = await api(`/api/gst/filing-board?period=${period.period}`)
    expect(board.body.rows.find((r: { period_id: string }) => r.period_id === period.id).gstr1.has_ack).toBe(true)
  })
  it('a client can have GST branches: each GSTIN is filed on its own row, and the switch lists them', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const last = previousPeriod(istToday())
    const mainProfile = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    await ensurePeriodJobs(prisma, mainProfile.id, last)
    // No branch before the main registration exists.
    const bare = await gstClient({ gstin: null })
    expect((await api(`/api/clients/${bare.id}/gst/branches`, { method: 'POST', body: { branch_name: 'X', gstin: '29AAPFU0939F1ZV' } })).status).toBe(400)
    // Bad GSTIN, then a good one.
    const bad = await api(`/api/clients/${c.id}/gst/branches`, { method: 'POST', body: { branch_name: 'Bengaluru', gstin: 'NOPE' } })
    expect(bad.status).toBe(400)
    const add = await api(`/api/clients/${c.id}/gst/branches`, { method: 'POST', body: { branch_name: 'Bengaluru', gstin: '29aapfu0939f1zv', state: 'Karnataka', filing_frequency: 'monthly' } })
    expect(add.status, JSON.stringify(add.body)).toBe(201)
    expect(add.body).toMatchObject({ gstin: '29AAPFU0939F1ZV', is_main: false, branch_name: 'Bengaluru' })
    // Same GSTIN twice is refused.
    expect((await api(`/api/clients/${c.id}/gst/branches`, { method: 'POST', body: { branch_name: 'Again', gstin: '29AAPFU0939F1ZV' } })).status).toBe(409)

    // The switch: main first, then the branch; picking the branch shows it.
    const main = await api(`/api/clients/${c.id}/gst`)
    expect(main.body).toMatchObject({ gstin: '27AAPFU0939F1ZV', is_main: true })
    expect(main.body.branches.map((b: { gstin: string }) => b.gstin)).toEqual(['27AAPFU0939F1ZV', '29AAPFU0939F1ZV'])
    const branch = await api(`/api/clients/${c.id}/gst?gst_profile_id=${add.body.id}`)
    expect(branch.body).toMatchObject({ id: add.body.id, gstin: '29AAPFU0939F1ZV', state: 'Karnataka' })

    // GST Filing: two rows for the client, the branch tagged.
    const board = await api(`/api/gst/filing-board?period=${last}`)
    const rows = board.body.rows.filter((r: { client_id: string }) => r.client_id === c.id)
    expect(rows.map((r: { gstin: string; branch_name: string | null }) => [r.gstin, r.branch_name])).toEqual([
      ['27AAPFU0939F1ZV', null], ['29AAPFU0939F1ZV', 'Bengaluru'],
    ])
    expect(rows[1].gstr1).not.toBeNull()

    // The nightly sync keeps the main one on the client's GSTIN and leaves the branch alone.
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await prisma.gstProfile.findMany({ where: { clientId: c.id, active: true } })).length).toBe(2)

    // Never mixed: a GSTIN already used by another client is refused.
    const other = await gstClient({ gstin: '24AAPFU0939F1ZV' })
    expect((await api(`/api/clients/${c.id}/gst/branches`, { method: 'POST', body: { branch_name: 'Gujarat', gstin: '24AAPFU0939F1ZV' } })).status).toBe(409)
    expect(other.id).toBeTruthy()

    // Never mixed: the acknowledgement file names the branch and its GSTIN.
    const branchPeriod = await prisma.gstCompliancePeriod.findFirstOrThrow({ where: { gstProfileId: add.body.id, period: last } })
    await prisma.gstFiling.updateMany({ where: { compliancePeriodId: branchPeriod.id, returnType: 'GSTR-1' }, data: { status: 'filed', arn: 'AA2911260000001', filedAt: new Date() } })
    const form = new FormData()
    form.append('file', new Blob([Buffer.from('%PDF-1.4\n%%EOF\n')], { type: 'application/pdf' }), 'ack.pdf')
    const up = await fetch(`${base}/api/gst/periods/${branchPeriod.id}/stages/gstr1/ack`, { method: 'POST', headers: { Cookie: cookie }, body: form })
    expect(up.status).toBe(201)
    const ackDoc = await prisma.clientDocument.findFirstOrThrow({ where: { id: ((await up.json()) as { data: { document_id: string } }).data.document_id } })
    expect(ackDoc.name).toContain('Bengaluru (29AAPFU0939F1ZV)')

    // Never mixed: each branch has its own GST checklist.
    const catalog = await api('/api/checklists/gst/catalog')
    const svc = catalog.body.services[0].id
    expect((await api(`/api/checklists/gst/clients/${c.id}/initialize?gst_profile_id=${add.body.id}`, { method: 'POST', body: { service_ids: [svc] } })).status).toBe(201)
    expect((await api(`/api/checklists/gst/clients/${c.id}?gst_profile_id=${add.body.id}`)).body.items).toHaveLength(1)
    expect((await api(`/api/checklists/gst/clients/${c.id}`)).body.items).toHaveLength(0)
    // The same service can be on the main checklist too, separately.
    expect((await api(`/api/checklists/gst/clients/${c.id}/initialize`, { method: 'POST', body: { service_ids: [svc] } })).status).toBe(201)
    expect((await api(`/api/checklists/gst/clients/${c.id}`)).body.items).toHaveLength(1)
    // Another client's branch id is refused.
    expect((await api(`/api/checklists/gst/clients/${other.id}?gst_profile_id=${add.body.id}`)).status).toBe(404)

    // Never mixed: the GST client view shows the chosen branch, without the main one's returns.
    const view = await api(`/api/gst/client-view/${c.id}?gst_profile_id=${add.body.id}`)
    expect(view.body.gst_profile).toMatchObject({ gstin: '29AAPFU0939F1ZV', is_main: false })
    expect(view.body.client.name).toContain('Bengaluru')
    expect((await api(`/api/gst/client-view/${c.id}`)).body.gst_profile.gstin).toBe('27AAPFU0939F1ZV')

    // Never mixed: reminders list the branch under its own name and key.
    const upcoming = await computeUpcoming(prisma, { today: istToday(), clientIdFilter: [c.id] })
    const names = new Set(upcoming.map((u) => u.clientName))
    const keys = upcoming.map((u) => u.key)
    expect(new Set(keys).size).toBe(keys.length)
    // Each item's name matches its own GSTIN: a branch item is never shown under the main name.
    for (const u of upcoming) {
      if (u.gstin === '29AAPFU0939F1ZV') expect(u.clientName).toContain('Bengaluru (29AAPFU0939F1ZV)')
      else expect(u.clientName).not.toContain('Bengaluru')
    }
    expect(names.size).toBeGreaterThan(0)

    // Switch the branch off: it leaves the board; the main one cannot be switched off here.
    expect((await api(`/api/clients/${c.id}/gst/branches/${main.body.id}`, { method: 'PATCH', body: { active: false } })).status).toBe(400)
    const off = await api(`/api/clients/${c.id}/gst/branches/${add.body.id}`, { method: 'PATCH', body: { active: false, branch_name: 'Bengaluru office' } })
    expect(off.body).toMatchObject({ active: false, branch_name: 'Bengaluru office' })
    const after = await api(`/api/gst/filing-board?period=${last}`)
    expect(after.body.rows.filter((r: { client_id: string }) => r.client_id === c.id)).toHaveLength(1)
  })
})

describe('dataReminderBody', () => {
  it('writes the due date for people and signs off with the firm', () => {
    const { body } = dataReminderBody('Acme', '2026-10', '2026-11-11', null, 'Kumar & Co')
    expect(body).toContain('GSTR-1 is due on 11 Nov 2026')
    expect(body.trimEnd().endsWith('\u2014 Kumar & Co')).toBe(true)
    expect(dataReminderBody('Acme', '2026-10', null, null).body.trimEnd().endsWith('Thank you.')).toBe(true)
  })
  it('without a portal link asks the client to reply, with no relative path', () => {
    const { body } = dataReminderBody('Acme', '2026-10', null, null)
    expect(body).toContain('reply to this email')
    expect(body).not.toContain('/portal/')
  })
})

describe('GET /api/gst/filing-board', () => {
  it('lists enrolled clients with their two jobs and Needs setup clients', async () => {
    const c = await gstClient()
    const bare = await gstClient({ gstin: null })
    const blank = await gstClient({ gstin: '' })
    await generateGstFilingJobs(prisma, '2026-11-05')
    const r = await api('/api/gst/filing-board?period=2026-10')
    expect(r.status).toBe(200)
    const row = r.body.rows.find((x: any) => x.client_id === c.id)
    expect(row).toMatchObject({ data_status: 'pending', gstr1: { status: 'pending' }, gstr3b: { status: 'pending' } })
    expect(r.body.needs_setup.some((x: any) => x.client_id === bare.id)).toBe(true)
    expect(r.body.needs_setup.some((x: any) => x.client_id === blank.id)).toBe(true)
    expect(r.body.tiles.clients).toBeGreaterThanOrEqual(1)
  })
  it('drops a client that left the GST Filing service', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    await ensurePeriodJobs(prisma, p.id, '2026-10')
    expect((await api('/api/gst/filing-board?period=2026-10')).body.rows.some((x: any) => x.client_id === c.id)).toBe(true)
    await prisma.clientService.updateMany({ where: { clientId: c.id }, data: { deletedAt: new Date() } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await api('/api/gst/filing-board?period=2026-10')).body.rows.some((x: any) => x.client_id === c.id)).toBe(false)
  })
  it('counts the period\'s GSTR-1/3B returns for the sidebar card: filed, total and overdue', async () => {
    const period = '2025-05'
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    await ensurePeriodJobs(prisma, p.id, period)
    const derived = (b: any) => {
      const cells = b.rows.flatMap((r: any) => [r.gstr1, r.gstr3b]).filter(Boolean)
      return {
        total: cells.length,
        filed: cells.filter((x: any) => ['filed', 'payment_pending', 'completed'].includes(x.status)).length,
        overdue: cells.filter((x: any) => x.overdue).length,
      }
    }
    const before = (await api(`/api/gst/filing-board?period=${period}`)).body
    expect(before.tiles.returns).toEqual(derived(before))
    // Filed with the payment still due counts as filed; the GSTR-1 stays open and late.
    await prisma.gstFiling.updateMany({ where: { gstProfileId: p.id, period, returnType: 'GSTR-3B' }, data: { status: 'payment_pending', arn: 'AA1' } })
    const after = (await api(`/api/gst/filing-board?period=${period}`)).body
    expect(after.tiles.returns).toEqual(derived(after))
    expect(after.tiles.returns.total).toBe(before.tiles.returns.total)
    expect(after.tiles.returns.filed).toBe(before.tiles.returns.filed + 1)
    expect(after.tiles.returns.overdue).toBe(before.tiles.returns.overdue - 1)
  })
})

describe('POST /api/gst/periods/:id/payment — record a GSTR-3B payment later', () => {
  async function filed3b(data: Record<string, unknown>) {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const { periodId } = await ensurePeriodJobs(prisma, p.id, '2026-09')
    await prisma.gstFiling.updateMany({ where: { gstProfileId: p.id, period: '2026-09', returnType: 'GSTR-3B' }, data: { arn: 'AA9', ...data } })
    const read = () => prisma.gstFiling.findFirstOrThrow({ where: { gstProfileId: p.id, period: '2026-09', returnType: 'GSTR-3B' } })
    return { periodId: periodId!, read }
  }
  it('a 3B filed with payment due becomes completed, with the date and challan', async () => {
    const f = await filed3b({ status: 'filed', paymentStatus: 'pending' })
    const r = await api(`/api/gst/periods/${f.periodId}/payment`, { method: 'POST', body: { payment_date: '2026-10-22', challan_ref: 'CIN123' } })
    expect(r.status).toBe(200)
    expect(await f.read()).toMatchObject({ status: 'completed', paymentStatus: 'completed', paymentDate: '2026-10-22', challanRef: 'CIN123' })
  })
  it('accepts a 3B in payment_pending status too (the board shows it as payment due)', async () => {
    const f = await filed3b({ status: 'payment_pending', paymentStatus: 'not_applicable' })
    const r = await api(`/api/gst/periods/${f.periodId}/payment`, { method: 'POST', body: { payment_date: '2026-10-22' } })
    expect(r.status).toBe(200)
    expect(await f.read()).toMatchObject({ status: 'completed', paymentStatus: 'completed', challanRef: null })
  })
  it('refuses a 3B that is not filed (no ARN), even when its payment status says pending', async () => {
    const f = await filed3b({ status: 'preparation', paymentStatus: 'pending' })
    expect((await api(`/api/gst/periods/${f.periodId}/payment`, { method: 'POST', body: { payment_date: '2026-10-22' } })).status).toBe(400)
    const noArn = await filed3b({ status: 'filed', paymentStatus: 'pending', arn: null })
    expect((await api(`/api/gst/periods/${noArn.periodId}/payment`, { method: 'POST', body: { payment_date: '2026-10-22' } })).status).toBe(400)
    expect(await f.read()).toMatchObject({ status: 'preparation', paymentDate: null })
  })
  it('refuses an impossible or future payment date, and a challan that is not text', async () => {
    const f = await filed3b({ status: 'filed', paymentStatus: 'pending' })
    for (const body of [
      { payment_date: '2026-02-31' },
      { payment_date: '2099-01-01' },
      { payment_date: '2026-10-22', challan_ref: { evil: 1 } },
    ]) {
      expect((await api(`/api/gst/periods/${f.periodId}/payment`, { method: 'POST', body })).status).toBe(400)
    }
    expect(await f.read()).toMatchObject({ status: 'filed', paymentDate: null })
  })
  it('needs a payment date, and a filed 3B', async () => {
    const f = await filed3b({ status: 'filed', paymentStatus: 'pending' })
    expect((await api(`/api/gst/periods/${f.periodId}/payment`, { method: 'POST', body: {} })).status).toBe(400)
    const open = await filed3b({ status: 'preparation', paymentStatus: 'not_applicable' })
    expect((await api(`/api/gst/periods/${open.periodId}/payment`, { method: 'POST', body: { payment_date: '2026-10-22' } })).status).toBe(400)
  })
})

describe('bell reminders and compliance calendar follow GST Filing', () => {
  async function enrolled(period = '2026-09') {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const { periodId } = await ensurePeriodJobs(prisma, p.id, period)
    return { c, p, periodId: periodId! }
  }
  it('a filed GSTR-1 produces no reminder; an unfiled overdue one still does; no GSTR-2B without a 2B record', async () => {
    const filed = await enrolled()
    const open = await enrolled()
    await prisma.gstFiling.updateMany({ where: { gstProfileId: filed.p.id, period: '2026-09', returnType: 'GSTR-1' }, data: { status: 'filed', arn: 'AA1' } })
    const items = await computeUpcoming(prisma, { today: '2026-10-12', clientIdFilter: [filed.c.id, open.c.id] })
    expect(items.filter((i) => i.clientId === filed.c.id)).toEqual([])
    expect(items.filter((i) => i.clientId === open.c.id).map((i) => `${i.kind}:${i.period}:${i.state}`)).toEqual(['GSTR1:2026-09:overdue'])
  })
  it('GSTR-2B is reminded only while its 2B record is still open', async () => {
    const a = await enrolled()
    await prisma.gstR2BRecord.create({ data: { compliancePeriodId: a.periodId, status: 'pending' } })
    const kinds = async () => (await computeUpcoming(prisma, { today: '2026-10-17', clientIdFilter: [a.c.id] })).map((i) => i.kind)
    expect(await kinds()).toContain('GSTR2B')
    await prisma.gstR2BRecord.update({ where: { compliancePeriodId: a.periodId }, data: { status: 'reconciliation_completed' } })
    expect(await kinds()).not.toContain('GSTR2B')
  })
  it('the bell links to Services → GST Filing', async () => {
    const a = await enrolled()
    await sendGstReminders(prisma, { today: '2026-10-12' })
    const u = await prisma.user.findFirst({ where: { employeeId: empId } })
    const n = await prisma.notification.findFirst({ where: { userId: u!.id, entityId: `gst:${a.c.id}:GSTR1:2026-09:overdue` } })
    expect(n?.actionUrl).toBe('/workstation/services/gst-filing')
  })
  it('the compliance calendar shows a filed GSTR-1 as filed and drops an untracked GSTR-2B', async () => {
    const a = await enrolled()
    await prisma.gstFiling.updateMany({ where: { gstProfileId: a.p.id, period: '2026-09', returnType: 'GSTR-1' }, data: { status: 'completed', arn: 'AA1' } })
    const rows = await gstRows(prisma, { clientIds: [a.c.id], organisationId: orgId, from: '2026-10-01', to: '2026-10-31', today: '2026-10-12', employees: new Map() })
    expect(rows.find((r) => r.form_code === 'GSTR1' && r.period_key === '2026-09')).toMatchObject({ status: 'filed', overdue: false })
    expect(rows.find((r) => r.form_code === 'GSTR3B' && r.period_key === '2026-09')).toMatchObject({ status: 'not_started' })
    expect(rows.some((r) => r.form_code === 'GSTR2B')).toBe(false)
  })
})

describe('POST /api/gst/periods/:id/stages — dates and payment fields', () => {
  async function period() {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const { periodId } = await ensurePeriodJobs(prisma, p.id, '2026-09')
    const read = (rt: string) => prisma.gstFiling.findFirstOrThrow({ where: { gstProfileId: p.id, period: '2026-09', returnType: rt } })
    return { periodId: periodId!, read }
  }
  it('an impossible filed date is a 400, not a 500; a future one is refused', async () => {
    const f = await period()
    expect((await api(`/api/gst/periods/${f.periodId}/stages/gstr1`, { method: 'POST', body: { status: 'in_preparation' } })).status).toBe(200)
    for (const filed_date of ['1999-13-45', '2026-02-30', '2099-01-01']) {
      const r = await api(`/api/gst/periods/${f.periodId}/stages/gstr1`, { method: 'POST', body: { status: 'filed', arn: 'AA3309260012345', filed_date } })
      expect(r.status).toBe(400)
    }
    expect((await f.read('GSTR-1')).status).not.toBe('filed')
  })
  it('payment_status must be a known value; payment date and challan are checked', async () => {
    const f = await period()
    const post = (body: Record<string, unknown>) => api(`/api/gst/periods/${f.periodId}/stages/gstr3b`, { method: 'POST', body })
    expect((await post({ status: 'preparation', payment_status: 'paid-ish' })).status).toBe(400)
    expect((await post({ status: 'preparation', payment_date: '2026-02-31' })).status).toBe(400)
    expect((await post({ status: 'preparation', payment_date: '2099-01-01' })).status).toBe(400)
    expect((await post({ status: 'preparation', challan_ref: { evil: 1 } })).status).toBe(400)
    expect((await post({ status: 'preparation', payment_status: 'pending', payment_date: '2026-10-20', challan_ref: 'CIN9' })).status).toBe(200)
    expect(await f.read('GSTR-3B')).toMatchObject({ paymentStatus: 'pending', paymentDate: '2026-10-20', challanRef: 'CIN9' })
  })
})

describe('the nightly sync respects edits made on the GST profile', () => {
  const other = async () => (await prisma.employee.create({
    data: { organisationId: orgId, employeeCode: uid('E'), firstName: 'Gst', lastName: 'Senior', fullName: uid('Gst Senior'), email: `${uid('g')}@x.local`, joiningDate: '2026-01-01', workScheduleId: (await prisma.workSchedule.findFirstOrThrow()).id },
  })).id
  it('a profile paused by hand stays paused; a reassignment on the profile stays', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    const senior = await other()
    expect((await api(`/api/gst/clients/${p.id}`, { method: 'PATCH', body: { active: false, assigned_employee_id: senior } })).status).toBe(200)
    await generateGstFilingJobs(prisma, '2026-11-05')
    expect(await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).toMatchObject({ active: false, assignedEmployeeId: senior })
    expect(await prisma.gstFiling.count({ where: { gstProfileId: p.id, period: '2026-10' } })).toBe(0)
    // Switched back on by hand: the sync keeps it on and still leaves the assignee alone.
    expect((await api(`/api/gst/clients/${p.id}`, { method: 'PATCH', body: { active: true } })).status).toBe(200)
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect(await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).toMatchObject({ active: true, assignedEmployeeId: senior })
  })
  it('a change on the service row still flows to the profile', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const senior = await other()
    await prisma.clientService.updateMany({ where: { clientId: c.id }, data: { assignedEmployeeId: senior } })
    await syncGstEnrolment(prisma, { clientId: c.id })
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).assignedEmployeeId).toBe(senior)
  })
})

describe('GST Filing service ended', () => {
  it('a completed or failed service stops the jobs', async () => {
    for (const status of ['completed', 'failed']) {
      const c = await gstClient()
      await syncGstEnrolment(prisma, { clientId: c.id })
      await prisma.clientService.updateMany({ where: { clientId: c.id }, data: { status } })
      await generateGstFilingJobs(prisma, '2026-11-05')
      const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
      expect(p.active).toBe(false)
      expect(await prisma.gstFiling.count({ where: { gstProfileId: p.id } })).toBe(0)
    }
  })
})

describe('quarterly (QRMP) filers', () => {
  it('adding GST Filing can enrol a quarterly filer', async () => {
    const c = await gstClient({ withService: false })
    const r = await api(`/api/clients/${c.id}/services`, { method: 'POST', body: { service_id: serviceId, assigned_employee_id: empId, filing_frequency: 'quarterly' } })
    expect(r.status).toBe(201)
    expect((await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })).filingFrequency).toBe('quarterly')
  })
  it('switching to quarterly removes the open monthly jobs of a non-quarter-end month, keeps filed ones', async () => {
    const c = await gstClient()
    await syncGstEnrolment(prisma, { clientId: c.id })
    const p = await prisma.gstProfile.findFirstOrThrow({ where: { clientId: c.id, isMain: true } })
    await ensurePeriodJobs(prisma, p.id, '2026-10') // not a quarter end
    await ensurePeriodJobs(prisma, p.id, '2026-08') // not a quarter end, GSTR-1 already filed
    await ensurePeriodJobs(prisma, p.id, '2026-09') // quarter end
    await prisma.gstFiling.updateMany({ where: { gstProfileId: p.id, period: '2026-08', returnType: 'GSTR-1' }, data: { status: 'filed', arn: 'AA3308260012345' } })
    expect((await api(`/api/gst/clients/${p.id}`, { method: 'PATCH', body: { filing_frequency: 'quarterly' } })).status).toBe(200)
    const live = await prisma.gstFiling.findMany({ where: { gstProfileId: p.id, deletedAt: null }, orderBy: [{ period: 'asc' }, { returnType: 'asc' }] })
    expect(live.map((f) => `${f.period} ${f.returnType}`)).toEqual(['2026-08 GSTR-1', '2026-09 GSTR-1', '2026-09 GSTR-3B'])
    const oct = await prisma.gstCompliancePeriod.findFirstOrThrow({ where: { gstProfileId: p.id, period: '2026-10' } })
    expect(oct.deletedAt).not.toBeNull()
    expect((await api('/api/gst/filing-board?period=2026-10')).body.rows.some((x: any) => x.client_id === c.id)).toBe(false)
  })
})
