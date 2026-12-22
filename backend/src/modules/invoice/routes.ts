import { Router } from 'express'
import type { Prisma } from '@prisma/client'
import { istToday } from '../../lib/dates.js'
import { fyOfDate } from '../compliance/engine.js'
import { z } from 'zod'
import { ApiError, handler, noContent, ok } from '../../lib/http.js'
import { requireSession } from '../../platform/auth.js'
import { requireWorkstation } from '../../platform/workstation/scope.js'
import { signedLink } from '../../platform/signedUrl.js'
import { InvoiceService, QR_MODES, TERMS, type ItemInput } from './service.js'
import { GST_RATES } from './totals.js'
import { listPayments, notifyPaymentRecorded, paymentBodySchema, paymentToApi, receiptNumberFor, setTdsCertificate, toPaymentInput } from './payments.js'
import { listReminders, sendInvoiceReminder } from './reminders.js'
import { refundBodySchema, refundToApi, toRefundInput } from './refunds.js'
import { prisma } from '../../lib/prisma.js'
import { isAccountAdmin } from '../../platform/roleRank.js'
import { writeAudit } from '../../platform/audit.js'
import { GSTIN_RE } from '../gst/validate.js'
import { firmGstin, firmOrgId, firmStateCode, formBool, placeOfSupplySchema, stateNameForCode } from './supply.js'
import { checkInvoiceLink, createInvoiceLink, listInvoiceLinks } from '../integrations/payment-links.js'
import { isGateway } from '../integrations/gateways.js'
import { fyMonths, isFy, monthsBetween, salesRegister, salesRegisterWorkbook, type RegisterPeriod } from './sales-register.js'
import { highestIssued, peekNext, resolvePrefix, seriesConfig } from '../../platform/workstation/numbering.js'

/**
 * Invoice HTTP surface — mounted at /api/invoices.
 *
 * Same pipeline as the rest of Workstation: authenticate → require the
 * permission (which returns the caller's scope) → Zod validate → service.
 *
 * NOTHING in any request body carries a total, a tax figure, an invoice
 * number or a timestamp. Totals are recomputed from the items on every write,
 * the number is allocated in the creating transaction and the clock is the
 * server's — which is what makes "the numbers add up" and "the number is
 * unique" properties of the API rather than rules the UI is trusted to keep.
 */
export const invoicesRouter = Router()

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')

function parse<T extends z.ZodTypeAny>(schema: T, data: unknown, message: string): z.infer<T> {
  const r = schema.safeParse(data)
  if (!r.success) {
    throw ApiError.badRequest(message, r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
  }
  return r.data
}

const itemSchema = z.object({
  service_id: z.string().nullish(),
  item_name: z.string().trim().min(1, 'Name the item.').max(200),
  description: z.string().trim().max(2000).nullish(),
  /* HSN for goods, SAC for services. Optional because a reimbursement line
     legitimately has neither, and §45 says not to block on a field that does
     not apply. Length-checked because GST codes are 4-8 digits. */
  hsn_sac: z.string().trim().regex(/^\d{4,8}$/, 'HSN/SAC is 4 to 8 digits.').nullish().or(z.literal('')),
  quantity_centi: z.coerce.number().int().positive('Quantity must be more than zero.').max(100_000_000),
  unit: z.string().trim().max(20).nullish(),
  rate_paise: z.coerce.number().int().nonnegative().max(1_000_000_000_0),
  discount_percent: z.coerce.number().int().min(0).max(100).default(0),
  /* The FULL slab. CGST/SGST are derived as half of it by totals.ts, which is
     why the body cannot send them separately — two independently settable
     halves is how a 9+10 invoice gets issued. */
  gst_rate_percent: z.coerce.number().int().refine((n) => (GST_RATES as readonly number[]).includes(n), {
    message: `GST rate must be one of ${GST_RATES.join(', ')}.`,
  }),
})

const bodySchema = z.object({
  client_id: z.string().min(1, 'Choose a client.'),
  invoice_date: ISO_DATE,
  terms: z.enum(TERMS).default('due_on_receipt'),
  due_date: ISO_DATE.nullish(),
  place_of_supply: placeOfSupplySchema,
  /* A hint only: the service derives the split from the place of supply and
     the firm's state whenever it can see both (supply.ts). */
  is_inter_state: formBool.default(false),
  discount_paise: z.coerce.number().int().nonnegative().max(1_000_000_000).default(0),
  notes: z.string().trim().max(2000).nullish(),

  billing_name: z.string().trim().max(200).nullish(),
  billing_address: z.string().trim().max(1000).nullish(),
  ship_same_as_bill: formBool.default(true),
  shipping_name: z.string().trim().max(200).nullish(),
  shipping_address: z.string().trim().max(1000).nullish(),
  /* Blank means "none"; anything else must be a real GSTIN, stored in
     capitals so the state-code prefix and the PAN read the same everywhere. */
  customer_gstin: z.string().trim().toUpperCase()
    .refine((v) => v === '' || GSTIN_RE.test(v), 'That is not a valid GSTIN. It is 15 characters: state code, PAN, entity digit, Z, checksum.')
    .transform((v) => v || null)
    .nullish(),

  bank_account_id: z.string().nullish(),
  template_id: z.string().trim().max(60).nullish(),
  signatory_name: z.string().trim().max(120).nullish(),
  signatory_designation: z.string().trim().max(120).nullish(),
  footer_note: z.string().trim().max(300).nullish(),
  qr_mode: z.enum(QR_MODES).default('upi_amount'),
  gst_applicable: z.boolean().optional(),
  /* Free text on purpose: a custom QR may hold a payment page, a portal
     link or a plain reference. Length-capped because the encoder refuses a
     payload too long to scan. */
  qr_value: z.string().trim().max(300).nullish(),
  /* An uploaded QR, inlined as a data URL. Restricted to raster image types
     — an SVG data URL is a script vector, and this one ends up rendered in a
     document other people open. 400 KB is generous for a QR and stops the
     row becoming a file store. */
  qr_image: z.string()
    .regex(/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/, 'Upload a PNG, JPEG or WebP image.')
    .max(400_000, 'That image is too large — 400 KB is the limit.')
    .nullish(),

  /* Layout and blocks are the builder's own shape; the server stores them
     verbatim and never interprets them, so passthrough objects are correct
     here — validating them would couple the API to the editor's internals. */
  layout_config: z.record(z.unknown()).nullish(),
  block_config: z.array(z.record(z.unknown())).nullish(),

  client_service_id: z.string().max(64).nullish(),
  audit_engagement_id: z.string().max(64).nullish(),

  items: z.array(itemSchema).min(1, 'An invoice needs at least one item.').max(200),
})

function toInput(b: z.infer<typeof bodySchema>) {
  return {
    clientId: b.client_id,
    invoiceDate: b.invoice_date,
    terms: b.terms,
    dueDate: b.due_date ?? null,
    placeOfSupply: b.place_of_supply ?? null,
    isInterState: b.is_inter_state,
    discountPaise: b.discount_paise,
    notes: b.notes ?? null,
    billingName: b.billing_name ?? null,
    billingAddress: b.billing_address ?? null,
    shipSameAsBill: b.ship_same_as_bill,
    shippingName: b.shipping_name ?? null,
    shippingAddress: b.shipping_address ?? null,
    customerGstin: b.customer_gstin ?? null,
    /* NOT `?? null`. `undefined` means the caller said nothing and the
       default account should apply; `null` means they explicitly chose None
       and no bank block should print. Collapsing the two makes "None"
       impossible to express. */
    bankAccountId: b.bank_account_id,
    templateId: b.template_id ?? null,
    layoutConfig: (b.layout_config ?? null) as never,
    blockConfig: (b.block_config ?? null) as never,
    signatoryName: b.signatory_name ?? null,
    signatoryDesignation: b.signatory_designation ?? null,
    footerNote: b.footer_note ?? null,
    qrMode: b.qr_mode,
    gstApplicable: b.gst_applicable,
    qrValue: b.qr_value ?? null,
    qrImage: b.qr_image ?? null,
    clientServiceId: b.client_service_id,
    auditEngagementId: b.audit_engagement_id,
    items: b.items.map<ItemInput>((i) => ({
      serviceId: i.service_id ?? null,
      itemName: i.item_name,
      description: i.description ?? null,
      hsnSac: i.hsn_sac || null,
      quantityCenti: i.quantity_centi,
      unit: i.unit ?? 'Nos',
      ratePaise: i.rate_paise,
      discountPercent: i.discount_percent,
      gstRatePercent: i.gst_rate_percent,
    })),
  }
}

invoicesRouter.get('/', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  const q = parse(
    z.object({
      status: z.string().optional(),
      client_id: z.string().optional(),
      /* With client_id = an organization: also its clients' invoices. */
      include_organization_clients: formBool.optional(),
      date_from: ISO_DATE.optional(),
      date_to: ISO_DATE.optional(),
      q: z.string().optional(),
      limit: z.coerce.number().int().positive().max(200).optional(),
      offset: z.coerce.number().int().nonnegative().optional(),
    }),
    req.query,
    'Invalid filters.',
  )
  ok(res, await InvoiceService.list(session, scope, {
    status: q.status, clientId: q.client_id, withOrganizationClients: q.include_organization_clients ?? false, dateFrom: q.date_from, dateTo: q.date_to,
    q: q.q, limit: q.limit, offset: q.offset,
  }))
}))

invoicesRouter.get('/summary', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  ok(res, await InvoiceService.summary(session, scope))
}))

/** Official docs → Sales register: the FY's issued invoices month by month. */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-09-30.')
const fyQuery = z.object({
  fy: z.string().refine(isFy, 'Use a financial year like 2026-27.').optional(),
  // One month of that year, e.g. 2026-09.
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-09.').optional(),
  // Or a date range instead of a year.
  from: isoDate.optional(),
  to: isoDate.optional(),
})
  .refine((q) => !q.month || fyMonths(q.fy ?? fyOfDate(istToday())).includes(q.month), { message: 'That month is not in the financial year.' })
  .refine((q) => !q.from === !q.to, { message: 'Give both a From and a To date.' })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'The From date is after the To date.' })
  .refine((q) => !q.from || !q.to || q.from > q.to || monthsBetween(q.from.slice(0, 7), q.to.slice(0, 7)).length <= 120, { message: 'Choose a range of ten years or less.' })
  .refine((q) => !q.from || (!q.fy && !q.month), { message: 'Choose a year or a date range, not both.' })

const periodOf = (q: z.infer<typeof fyQuery>): RegisterPeriod => (q.from && q.to ? { from: q.from, to: q.to } : { fy: q.fy, month: q.month })

/** A file name for the period: sales-register-2026-27 / -2026-09 / -2026-06-15-to-2026-09-30. */
const periodName = (reg: { fy: string | null; month: string | null; from: string; to: string; range: boolean }) =>
  reg.range ? `${reg.from}-to-${reg.to}` : reg.month ?? reg.fy

invoicesRouter.get('/sales-register', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  const q = parse(fyQuery, req.query, 'Invalid year, month or dates.')
  ok(res, await salesRegister(session, scope, periodOf(q)))
}))

invoicesRouter.get('/sales-register/export', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  const q = parse(fyQuery, req.query, 'Invalid year, month or dates.')
  const reg = await salesRegister(session, scope, periodOf(q))
  const buf = await (await salesRegisterWorkbook(reg)).xlsx.writeBuffer()
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="sales-register-${periodName(reg)}.xlsx"`)
  res.setHeader('Cache-Control', 'no-store')
  res.end(Buffer.from(buf as ArrayBuffer))
}))

/** The bank accounts that may be printed on an invoice (§26). */
invoicesRouter.get('/bank-accounts', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.invoice.read')
  ok(res, await InvoiceService.bankAccounts(session))
}))

/**
 * The firm's own bank accounts decide where every client pays, so adding,
 * defaulting or retiring one is an owner action (Admin / Super Admin), not
 * something any invoice editor may do — and each change is audited.
 */
function requireBankAccountAdmin(session: ReturnType<typeof requireSession>) {
  if (!isAccountAdmin(session)) throw ApiError.forbidden('Only an Admin can change the firm bank accounts.')
}

/** Add a bank account that may be printed on an invoice (§26). */
invoicesRouter.post('/bank-accounts', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.invoice.manage')
  requireBankAccountAdmin(session)
  const b = parse(
    z.object({
      label: z.string().trim().min(1, 'Name the account.').max(80),
      account_number: z.string().trim().min(4, 'Enter the account number.').max(30),
      account_type: z.string().trim().max(30).default('Current'),
      account_holder: z.string().trim().min(1, 'Enter the account holder.').max(120),
      bank_name: z.string().trim().min(1, 'Enter the bank.').max(120),
      branch_name: z.string().trim().max(120).nullish(),
      /* 11 characters, bank code + 0 + branch — checked because a wrong IFSC
         is a payment that silently goes nowhere. */
      ifsc_code: z.string().trim().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'IFSC is 11 characters, e.g. KKBK0008660.'),
      upi_id: z.string().trim().max(80).nullish(),
      is_default: formBool.optional(),
    }),
    req.body,
    'Check the bank account.',
  )
  const account = await InvoiceService.createBankAccount(session, {
    label: b.label,
    accountNumber: b.account_number,
    accountType: b.account_type,
    accountHolder: b.account_holder,
    bankName: b.bank_name,
    branchName: b.branch_name ?? null,
    ifscCode: b.ifsc_code,
    upiId: b.upi_id ?? null,
    isDefault: b.is_default,
  })
  await writeAudit({
    actorUserId: session.userId, action: 'invoice.bank_account_added', entityType: 'FirmBankAccount',
    entityId: account.id,
    after: { label: b.label, bank: b.bank_name, ifsc: b.ifsc_code, last4: b.account_number.slice(-4), is_default: b.is_default ?? null },
    req,
  })
  ok(res, account, 201)
}))

invoicesRouter.delete('/bank-accounts/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.invoice.manage')
  requireBankAccountAdmin(session)
  await InvoiceService.deactivateBankAccount(session, req.params.id)
  await writeAudit({
    actorUserId: session.userId, action: 'invoice.bank_account_retired', entityType: 'FirmBankAccount',
    entityId: req.params.id, req,
  })
  noContent(res)
}))

/**
 * The firm's own GSTIN (settings). It is the supplier on every tax invoice
 * and its state decides IGST vs CGST + SGST, so changing it is an Admin's
 * call and audited. Invoices cannot be sent while it is blank.
 */
invoicesRouter.get('/firm-gst', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.invoice.read')
  const gstin = await firmGstin()
  const code = firmStateCode(gstin)
  ok(res, { gstin, state_code: code, state: stateNameForCode(code) })
}))

invoicesRouter.put('/firm-gst', handler(async (req, res) => {
  const session = requireSession(req)
  if (!isAccountAdmin(session)) throw ApiError.forbidden("Only an Admin can change the firm's GSTIN.")
  const b = parse(
    z.object({
      gstin: z.string().trim().toUpperCase()
        .refine((v) => v === '' || (GSTIN_RE.test(v) && stateNameForCode(v.slice(0, 2)) !== null), 'That is not a valid GSTIN. It is 15 characters: state code, PAN, entity digit, Z, checksum.')
        .transform((v) => v || null),
    }),
    req.body,
    "Check the firm's GSTIN.",
  )
  const orgId = await firmOrgId()
  const org = orgId ? await prisma.organisation.findUnique({ where: { id: orgId }, select: { id: true, gstin: true } }) : null
  if (!org) throw ApiError.notFound('No firm record.')
  await prisma.organisation.update({ where: { id: org.id }, data: { gstin: b.gstin } })
  await writeAudit({
    actorUserId: session.userId, action: 'invoice.firm_gstin_changed', entityType: 'Organisation', entityId: org.id,
    before: { gstin: org.gstin }, after: { gstin: b.gstin }, req,
  })
  const code = firmStateCode(b.gstin)
  ok(res, { gstin: b.gstin, state_code: code, state: stateNameForCode(code) })
}))

/**
 * Invoice and quotation numbers (Settings → Invoice & quotation numbers).
 * Reading is for anyone who raises invoices; changing is an Admin's call and
 * audited, like the firm's GSTIN. See platform/workstation/numbering.ts.
 */
async function numberingView() {
  const today = istToday()
  const out: Record<string, unknown> = {}
  for (const kind of ['invoice', 'quotation'] as const) {
    const cfg = await seriesConfig(prisma, kind)
    const prefix = resolvePrefix(cfg.prefix, today)
    const next = await peekNext(prisma, kind, today, cfg)
    out[kind] = {
      prefix: cfg.prefix,
      digits: cfg.digits,
      resolved_prefix: prefix,
      highest_issued: await highestIssued(prisma, kind, prefix),
      next_number: Number(next.slice(prefix.length)),
      next_preview: next,
    }
  }
  return out
}

invoicesRouter.get('/numbering', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.invoice.read')
  ok(res, await numberingView())
}))

const PREFIX_RE = /^[A-Za-z0-9/\-_. ]*$/
const seriesBody = z.object({
  prefix: z.string().trim().min(1, 'Give a prefix.').max(30)
    .refine((v) => PREFIX_RE.test(v.replace(/\{(YYYY|FY|FY2)\}/g, '')), 'Letters, digits, / - _ . and {YYYY}, {FY} or {FY2} only.'),
  digits: z.coerce.number().int().min(1).max(10),
  next_number: z.coerce.number().int().min(1).max(999_999_999).nullish(),
})

invoicesRouter.put('/numbering', handler(async (req, res) => {
  const session = requireSession(req)
  if (!isAccountAdmin(session)) throw ApiError.forbidden('Only an Admin can change invoice and quotation numbers.')
  const b = parse(z.object({ invoice: seriesBody.optional(), quotation: seriesBody.optional() }), req.body, 'Check the numbering.')
  const orgId = await firmOrgId()
  const org = orgId ? await prisma.organisation.findUnique({ where: { id: orgId }, select: { id: true, numberingConfig: true } }) : null
  if (!org) throw ApiError.notFound('No firm record.')
  const today = istToday()
  const before = (org.numberingConfig ?? {}) as Record<string, unknown>
  const after: Record<string, unknown> = { ...before }
  const issues: { path: string; message: string }[] = []
  for (const kind of ['invoice', 'quotation'] as const) {
    const s = b[kind]
    if (!s) continue
    const prefix = resolvePrefix(s.prefix, today)
    const highest = await highestIssued(prisma, kind, prefix)
    // A number at or below one already issued would repeat it.
    if (s.next_number && s.next_number <= highest) {
      issues.push({ path: `${kind}.next_number`, message: `${prefix}${String(highest).padStart(s.digits, '0')} is already issued, so the next number must be ${highest + 1} or more.` })
      continue
    }
    after[kind] = {
      prefix: s.prefix, digits: s.digits,
      start: s.next_number ?? null, start_prefix: s.next_number ? prefix : null,
    }
  }
  if (issues.length) throw ApiError.badRequest('Check the numbering.', issues)
  await prisma.organisation.update({ where: { id: org.id }, data: { numberingConfig: after as Prisma.InputJsonValue } })
  await writeAudit({
    actorUserId: session.userId, action: 'settings.numbering_changed', entityType: 'Organisation', entityId: org.id,
    before, after, req,
  })
  ok(res, await numberingView())
}))

invoicesRouter.get('/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  ok(res, await InvoiceService.get(session, scope, req.params.id))
}))

invoicesRouter.post('/', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  const body = parse(bodySchema, req.body, 'Check the invoice details.')
  ok(res, await InvoiceService.create(session, scope, toInput(body)), 201)
}))

invoicesRouter.put('/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  const body = parse(bodySchema, req.body, 'Check the invoice details.')
  ok(res, await InvoiceService.update(session, scope, req.params.id, toInput(body)))
}))

invoicesRouter.post('/:id/send', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  ok(res, await InvoiceService.send(session, scope, req.params.id))
}))

invoicesRouter.get('/:id/payments', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  await InvoiceService.get(session, scope, req.params.id)
  ok(res, { items: await listPayments(req.params.id) })
}))

// One payment, or one instalment of a split. Date / mode / reference are
// optional so older clients that send only { amount_paise } keep working.
invoicesRouter.post('/:id/payments', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  const body = parse(paymentBodySchema, req.body, 'Check the payment.')
  const input = toPaymentInput(body)
  const invoice = await InvoiceService.recordPayment(session, scope, req.params.id, input)
  await writeAudit({
    actorUserId: session.userId, action: 'invoice_payment.recorded', entityType: 'Invoice', entityId: req.params.id,
    after: { amount_paise: input.amountPaise, tds_paise: input.tdsPaise ?? 0, tds_section: input.tdsSection ?? null, paid_on: input.paidOn, mode: input.mode, reference: input.reference ?? null },
    req,
  })
  await notifyPaymentRecorded(req.params.id, input.amountPaise + (input.tdsPaise ?? 0), session)
  ok(res, invoice)
}))

invoicesRouter.delete('/:id/payments/:paymentId', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  const invoice = await InvoiceService.removePayment(session, scope, req.params.id, req.params.paymentId)
  await writeAudit({
    actorUserId: session.userId, action: 'invoice_payment.removed', entityType: 'Invoice', entityId: req.params.id,
    after: { payment_id: req.params.paymentId }, req,
  })
  ok(res, invoice)
}))

/** Form 16A arrives after the payment — mark the TDS certificate received (or not). */
invoicesRouter.patch('/:id/payments/:paymentId', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  await InvoiceService.get(session, scope, req.params.id)
  const b = parse(z.object({ tds_certificate_received: formBool }), req.body, 'Check the payment.')
  const row = await setTdsCertificate(req.params.id, req.params.paymentId, b.tds_certificate_received, session.userId)
  await writeAudit({
    actorUserId: session.userId, action: 'invoice_payment.tds_certificate', entityType: 'InvoicePayment', entityId: row.id,
    after: { tds_certificate_received: b.tds_certificate_received }, req,
  })
  ok(res, { payment: { ...paymentToApi(row), receipt_number: await receiptNumberFor(row) } })
}))

// Gateway payment links (Razorpay / Cashfree — Integrations → Payment
// gateways). Creating / checking one records money, so it needs the same
// permission as recording a payment by hand.
invoicesRouter.get('/:id/payment-links', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  await InvoiceService.get(session, scope, req.params.id)
  const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: req.params.id }, select: { organisationId: true } })
  ok(res, await listInvoiceLinks(req.params.id, inv.organisationId))
}))

invoicesRouter.post('/:id/payment-links', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  await InvoiceService.get(session, scope, req.params.id)
  const g = req.body?.gateway
  if (g !== undefined && g !== null && g !== '' && !isGateway(g)) throw ApiError.badRequest('gateway must be razorpay or cashfree.')
  ok(res, await createInvoiceLink(req.params.id, { gateway: isGateway(g) ? g : undefined, userId: session.userId }))
}))

invoicesRouter.post('/:id/payment-links/:linkId/check', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  await InvoiceService.get(session, scope, req.params.id)
  ok(res, await checkInvoiceLink(req.params.id, req.params.linkId, session.userId))
}))

/** Signed link to the payment receipt PDF (served by billing-signed.ts). */
invoicesRouter.get('/:id/payments/:paymentId/receipt-url', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  await InvoiceService.get(session, scope, req.params.id)
  const row = await prisma.invoicePayment.findFirst({ where: { id: req.params.paymentId, invoiceId: req.params.id, deletedAt: null }, select: { id: true } })
  if (!row) throw ApiError.notFound('Payment not found.')
  ok(res, signedLink(`/api/invoice-payments/${row.id}/receipt`, `receipt:${row.id}`, session.userId))
}))

// ── Refunds ────────────────────────────────────────────────────────────────
// Money paid back to the client when the invoice is settled beyond its total
// (a credit note after payment). Partners only (workstation.invoice.refund).
// Capped at the cash actually received; paying back the TDS portion needs an
// explicit include_tds, which is recorded in the audit row.
invoicesRouter.post('/:id/refunds', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.refund')
  const body = parse(refundBodySchema, req.body, 'Check the refund.')
  const input = toRefundInput(body)
  const { invoice, refund } = await InvoiceService.recordRefund(session, scope, req.params.id, input)
  await writeAudit({
    actorUserId: session.userId, action: 'invoice_refund.recorded', entityType: 'Invoice', entityId: req.params.id,
    after: {
      refund_id: refund.id, refund_number: refund.refund_number, amount_paise: input.amountPaise, refunded_on: input.refundedOn,
      mode: input.mode, reference: input.reference ?? null, credit_note_id: input.creditNoteId ?? null,
      include_tds: input.includeTds,
    },
    req,
  })
  ok(res, invoice)
}))

invoicesRouter.delete('/:id/refunds/:refundId', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.refund')
  const before = await prisma.invoiceRefund.findFirst({ where: { id: req.params.refundId, invoiceId: req.params.id, deletedAt: null } })
  const invoice = await InvoiceService.removeRefund(session, scope, req.params.id, req.params.refundId)
  await writeAudit({
    actorUserId: session.userId, action: 'invoice_refund.removed', entityType: 'Invoice', entityId: req.params.id,
    before: before ? refundToApi(before) : { refund_id: req.params.refundId }, req,
  })
  ok(res, invoice)
}))

/** Signed link to the refund voucher PDF (served by billing-signed.ts). */
invoicesRouter.get('/:id/refunds/:refundId/voucher-url', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  await InvoiceService.get(session, scope, req.params.id)
  const row = await prisma.invoiceRefund.findFirst({ where: { id: req.params.refundId, invoiceId: req.params.id, deletedAt: null }, select: { id: true } })
  if (!row) throw ApiError.notFound('Refund not found.')
  ok(res, signedLink(`/api/invoice-refunds/${row.id}/voucher`, `refund:${row.id}`, session.userId))
}))

/** Email the client a reminder for an overdue invoice, with its PDF link. */
invoicesRouter.post('/:id/remind', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  await InvoiceService.get(session, scope, req.params.id)
  ok(res, await sendInvoiceReminder(req.params.id, { actorUserId: session.userId, stage: 'manual', replyTo: session.email, req }))
}))

invoicesRouter.get('/:id/reminders', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  await InvoiceService.get(session, scope, req.params.id)
  ok(res, { items: await listReminders(req.params.id) })
}))

// Cancelling a sent invoice: Senior Associate and above.
invoicesRouter.post('/:id/cancel', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.cancel')
  const body = parse(z.object({ reason: z.string().trim().max(500).optional() }), req.body ?? {}, 'Check the reason.')
  ok(res, await InvoiceService.cancel(session, scope, req.params.id, body.reason))
}))

/**
 * A short-lived signed link to the PDF, for WhatsApp and email — the same
 * mechanism the quotation uses, so the document can be shared without handing
 * out a session.
 */
invoicesRouter.get('/:id/pdf-url', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.read')
  const inv = await InvoiceService.get(session, scope, req.params.id)
  ok(res, signedLink(`/api/invoices/${inv.id}/pdf`, `invoice:${inv.id}`, session.userId))
}))

invoicesRouter.delete('/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.invoice.manage')
  await InvoiceService.remove(session, scope, req.params.id)
  noContent(res)
}))
