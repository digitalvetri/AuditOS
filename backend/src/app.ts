import cors from 'cors'
import cookieParser from 'cookie-parser'
import express from 'express'
import { env } from './lib/env.js'
import { ApiError, errorMiddleware, handler, ok } from './lib/http.js'
import { prisma } from './lib/prisma.js'
import { isAllowedOrigin } from './lib/origin.js'
import { authenticate, pageGate } from './platform/auth.js'
import { authRouter } from './modules/auth.routes.js'
import { employeesRouter } from './modules/employees.routes.js'
import { articleshipRouter } from './modules/articleship/routes.js'
import { usersRouter } from './modules/users.routes.js'
import { attendanceRouter } from './modules/attendance.routes.js'
import { leaveRouter } from './modules/leave.routes.js'
import { documentsRouter } from './modules/documents.routes.js'
import { settingsRouter } from './modules/settings.routes.js'
import { onboardingRouter } from './modules/onboarding.routes.js'
import { dataProtectionRouter } from './modules/data-protection/routes.js'
import { auditRouter, dashboardRouter, notificationsRouter, platformRouter } from './modules/platform.routes.js'
import { payrollRouter, salaryRouter } from './modules/payroll/routes.js'
import { expensesRouter } from './modules/expenses/routes.js'
import { accountsRouter, paymentsRouter } from './modules/accounts/routes.js'
import { chatsRouter, chatAttachmentsRouter } from './modules/messages/routes.js'
import { reportsRouter } from './modules/reports/routes.js'
import { signedRouter } from './modules/signed.routes.js'
// Workstation (AUDIT_OS_WORKSTATION.md §8) — the operational workspace.
import { leadsRouter } from './modules/workstation/leads.routes.js'
import { clientsRouter } from './modules/workstation/clients.routes.js'
import { clientImportRouter } from './modules/workstation/client-import.routes.js'
import { clientFoldersRouter, clientFilesSignedRouter } from './modules/workstation/client-folders.routes.js'
import { folderAccessRouter } from './modules/workstation/folder-access.routes.js'
import { organizationsRouter } from './modules/workstation/organizations.routes.js'
import { clientShareLinkRouter, clientPortalPublicRouter } from './modules/workstation/client-portal.routes.js'
import { clientMergeRouter } from './modules/workstation/client-merge.routes.js'
import { servicesRouter, serviceCatalogRouter } from './modules/workstation/services.routes.js'
import { forKind, partnershipRouter, partnershipSignedRouter } from './modules/partnership/routes.js'
import { postRegistrationRouter } from './modules/partnership/compliance.js'
import { registrationsRouter } from './modules/registration/routes.js'
import { followUpsRouter } from './modules/workstation/followups.routes.js'
import {
  documentsRouter as wsDocumentsRouter,
  documentCategoriesRouter,
  workstationSignedRouter,
} from './modules/workstation/documents.routes.js'
import { workstationRouter } from './modules/workstation/workstation.routes.js'
import { einvoiceEwbRouter } from './modules/workstation/einvoice-ewb/routes.js'
// Tools (Converters & Utilities) — registry-driven file conversions.
import { toolsRouter, toolJobsRouter, toolDocumentsRouter, toolsSignedRouter } from './modules/tools/routes.js'
// Audit Automation (AMENDMENT-02-REPOTIC-GAPS.md) — bank-statement pipeline
// with password support, scanned-document rejection, per-client dedupe.
import { auditAutomationRouter } from './modules/audit-automation/routes.js'
// Audit Automation · GST reconciliation (GSTR-2B vs Purchase Register).
import { gstRouter } from './modules/audit-automation/gst.routes.js'
// Repotic · Ecommerce GSTR-1 pipeline (REPOTIC-MODULE.md Phase 1+).
import { repoticRouter } from './modules/repotic/routes.js'
// Bookkeeping — native double-entry accounting module.
import { bookkeepingRouter } from './modules/bookkeeping/routes.js'
import { tasksRouter } from './modules/task/routes.js'
import { quotationsRouter } from './modules/quotation/routes.js'
import { invoicesRouter } from './modules/invoice/routes.js'
import { paymentSummaryRouter } from './modules/payment-summary/routes.js'
import { creditNotesRouter } from './modules/credit-note/routes.js'
import { recurringInvoicesRouter } from './modules/recurring/routes.js'
import { billingSignedRouter } from './modules/invoice/billing-signed.js'
import { engagementRouter } from './modules/engagement/routes.js'
import { serviceMasterRouter } from './modules/service-master/routes.js'
import { auditFilesRouter } from './modules/audit/routes.js'
import { docsRouter } from './modules/docs/routes.js'
import { docTemplatesRouter } from './modules/docs/templates.routes.js'
import { checklistRouter } from './modules/checklist/routes.js'
// GST compliance — Workstation → Services → Registration → GST Registration.
import { gstRouter as gstComplianceRouter } from './modules/gst/routes.js'
import { gstAckRouter } from './modules/gst/ack.routes.js'
import { gstPortalRouter } from './modules/gst-portal/routes.js'
import { tdsPortalRouter } from './modules/tds-portal/routes.js'
import { registrationCredentialsRouter } from './modules/registration/credentials.routes.js'
// Government-portal autofill extension (Phase 1) — remove these two lines and
// the module folder to drop the feature.
import { portalAutofillRouter, extensionCredentialsRouter } from './modules/portal-autofill/routes.js'
import { tdsServiceRouter } from './modules/tds/routes.js'
// Compliance calendar, notices register, DSC register, 26AS recon (docs/compliance/README.md).
import { complianceRouter } from './modules/compliance/routes.js'
import { noticesRegisterRouter } from './modules/notices-register/routes.js'
import { dscRouter } from './modules/dsc/routes.js'
import { tdsReconRouter } from './modules/tds-recon/routes.js'
import { aisReconRouter } from './modules/ais-recon/routes.js'
import { ewayBillsRouter } from './modules/workstation/eway-bills.routes.js'
// GST departmental notices (DRC-07 / DRC-01 / ASMT-10 / GSTR-3A) — upload the
// scanned notice, OCR + Groq extract the facts, practitioner enters grounds,
// Groq drafts the reply letter. Needs GROQ_API_KEY in the environment, OR the
// firm configures its own key via Integrations → AI provider.
import { clientNoticesRouter, noticesRouter } from './modules/notices/routes.js'
// Integrations → AI provider: per-organisation Groq (future: Anthropic / OpenAI)
// API key configuration, encrypted at rest via portalCrypto.
import { integrationsAiRouter } from './modules/integrations/ai.routes.js'
import { paymentGatewaysRouter } from './modules/integrations/payment-gateways.routes.js'
import { paymentWebhooksRouter } from './modules/integrations/payment-webhooks.routes.js'
// Tally Export — bank statement → TallyPrime Excel file (docs/tally-export/README.md).
import { tallyExportRouter } from './modules/tally-export/routes.js'
// Books — Zoho Books integration under TOOLS (docs/books-zoho/README.md).
import { booksRouter, booksCallbackRouter } from './modules/books/routes.js'
// Email a quotation / invoice / engagement letter with its PDF attached (SMTP).
import { shareRouter } from './modules/share/routes.js'
// Zoho Payments (docs/zoho-payments/README.md) — firm-collections integration.
// Callback is public (state-signed); the rest is behind the finance permission.
import { zpayRouter, zpayCallbackRouter } from './modules/zpay/routes.js'
import { createFakeZohoRouter } from './modules/zpay/fake-zoho.js'
import { zpayConfig, zpayShouldMountFake } from './modules/zpay/config.js'
import { bigintReplacer } from './lib/json.js'

/**
 * The HTTP surface. Every route below /api answers in the Part 1 envelope
 * ({ data } / { error }), so the React adapter in src/services/api.ts needs
 * no branch between mock mode and real mode.
 *
 * Pipeline per request: authenticate → authorize → validate → handle → audit.
 * `authenticate` is mounted once, here; authorization is per route because
 * the permission differs per route.
 */
export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  // Requests arrive Traefik (Coolify) → nginx (frontend container) → API, so
  // the socket peer is a private proxy address, and a hop count of 1 would
  // take nginx's view of the client (Traefik) as the "client". Trust every
  // loopback / link-local / private hop instead: req.ip is then the
  // right-most PUBLIC address in X-Forwarded-For — the real client, which a
  // spoofed left-hand XFF entry cannot override. Login throttling and
  // AuditLog.ip depend on it.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal')
  // Safety net: a bigint (client-books money is int8) must never turn a
  // response into a 500. Services convert paise to numbers themselves.
  app.set('json replacer', bigintReplacer)

  // Credentialed CORS: an explicit origin allow-list, never '*'. Note that
  // this applies to proxied dev traffic too — Vite forwards the browser's
  // Origin header verbatim (changeOrigin: false), so /api through the proxy
  // is NOT same-origin as far as this server is concerned. Outside
  // production any loopback/private-LAN origin is accepted as well, so a
  // changed machine IP does not silently break login (see lib/origin.ts).
  const corsGuard = cors({
    origin(origin, callback) {
      if (!origin || isAllowedOrigin(origin, env.webOrigins, !env.isProduction)) {
        return callback(null, true)
      }
      // A named 403, not an opaque 500: the browser still blocks the
      // response, but the status and body say exactly what to fix.
      callback(new ApiError(403, 'origin_not_allowed',
        `Origin ${origin} is not allowed. Add it to WEB_ORIGIN.`))
    },
    credentials: true,
  })
  // The portal-autofill extension's credential redemption is called from the
  // extension (Origin chrome-extension://…) with no cookies — it is authorised
  // by a signed single-use launch token, so the cookie-CSRF origin guard does
  // not apply to it. Every other route keeps the allow-list.
  //
  // For the extension path, explicit CORS: the extension sends
  // credentials:"omit" and no session cookie is involved, so '*' is correct —
  // the launchToken is the only credential. Chrome preflights the POST because
  // Content-Type is application/json, so OPTIONS must be answered here.
  app.use((req, res, next) => {
    if (req.path === '/api/extension/credentials/request') {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      res.setHeader('Vary', 'Origin')
      if (req.method === 'OPTIONS') { res.sendStatus(204); return }
      return next()
    }
    return corsGuard(req, res, next)
  })
  // Razorpay / Cashfree webhooks: public (the HMAC signature is the
  // authorization) and RAW — the signature covers the exact bytes received,
  // so this must come before the JSON / urlencoded parsers and `authenticate`.
  app.use('/api/payments/webhooks', express.raw({ type: '*/*', limit: '1mb' }), paymentWebhooksRouter)
  app.use(cookieParser())
  // The PDF editor sends its edits (with any images placed) in one save.
  app.use('/api/tools/pdf-editor/jobs', express.json({ limit: '12mb' }))
  app.use(express.json({ limit: '1mb' }))
  app.use(express.urlencoded({ extended: true }))

  // Liveness AND readiness: the API is only "up" when it can reach Postgres.
  // A short timeout so a hung database fails the health check instead of
  // hanging it.
  app.get('/api/health', handler(async (_req, res) => {
    const at = new Date().toISOString()
    try {
      await Promise.race([
        prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000).unref()),
      ])
      ok(res, { status: 'up', db: 'up', at })
    } catch (e) {
      console.error('[health] database check failed', e instanceof Error ? e.message : e)
      res.status(503).json({ error: { code: 'db_unavailable', message: 'The database is not reachable.' }, data: { status: 'degraded', db: 'down', at } })
    }
  }))

  // Public: login. /me and /logout authenticate inside the router.
  app.use('/api/auth', authRouter)

  // Public: signed-URL downloads. The HMAC in the query string IS the
  // authorization, which is what lets a browser navigation fetch the file.
  app.use('/api', signedRouter)
  // Credit note PDFs and payment receipts — signed links, like the invoice PDF.
  app.use('/api', billingSignedRouter)
  // Workstation document downloads authorise via the HMAC in the query
  // string, so they mount alongside the other signed routes — before
  // `authenticate`, which a browser navigation cannot satisfy.
  app.use('/api', workstationSignedRouter)
  // Tool outputs download the same way: the HMAC in the query string is the
  // authorization, so a plain browser navigation can fetch the bytes.
  app.use('/api', toolsSignedRouter)
  // Partnership Registration uploads — real bytes, same signed-link rule.
  app.use('/api', partnershipSignedRouter)
  // Imported source files listed in a client's Documents folders.
  app.use('/api', clientFilesSignedRouter)
  // A client's live document link: the random token in the path is the
  // authorization (revocable — see client-portal.routes.ts).
  app.use('/api', clientPortalPublicRouter)

  // Zoho Payments OAuth callback. Public because the redirect from
  // accounts.zoho.in is a top-level browser navigation and we cannot
  // count on the session cookie surviving cross-site — the signed `state`
  // param is what authorises the call.
  app.use('/api/zpay', zpayCallbackRouter)
  // Zoho Books OAuth callback: a browser redirect from Zoho, authenticated by
  // the signed state parameter rather than the session cookie.
  app.use('/api/books', booksCallbackRouter)

  // Fake Zoho, in-process. Mounted OUTSIDE /api so it never inherits the
  // authenticate middleware; only when ZPAY_MODE=fake. The boot-safe check
  // means an unconfigured production deployment still starts — full config
  // resolution (and any missing-credential error) is deferred until an
  // actual zpay endpoint is called.
  if (zpayShouldMountFake()) {
    app.use('/fake-zoho', createFakeZohoRouter(zpayConfig()))
  }

  // Portal autofill extension: credential redemption is authorised by the
  // signed single-use launch token, not the session cookie.
  app.use('/api/extension', extensionCredentialsRouter)

  // Everything else requires a session.
  app.use('/api', authenticate)
  app.use('/api', pageGate)

  app.use('/api/employees', employeesRouter)
  app.use('/api/articleship', articleshipRouter)
  app.use('/api/users', usersRouter)
  // Salary lives under an employee but is owned by payroll (§8.4).
  app.use('/api/employees/:id/salary', salaryRouter)
  app.use('/api/attendance', attendanceRouter)
  app.use('/api/leaves', leaveRouter)
  app.use('/api/documents', documentsRouter)
  app.use('/api/settings/onboarding', onboardingRouter)
  app.use('/api/settings', settingsRouter)
  app.use('/api/notifications', notificationsRouter)
  app.use('/api/audit-logs', auditRouter)
  // Platform admin surfaces (audit-log chain verification).
  app.use('/api/platform', platformRouter)
  app.use('/api/dashboard', dashboardRouter)
  app.use('/api/payroll', payrollRouter)
  app.use('/api/expenses', expensesRouter)
  app.use('/api/accounts', accountsRouter)
  app.use('/api/payments', paymentsRouter)
  app.use('/api/chats', chatsRouter)
  // Chat image bytes — its own mount so it is not shadowed by /:id/… above.
  app.use('/api/chat-attachments', chatAttachmentsRouter)
  app.use('/api/reports', reportsRouter)

  // ── Workstation ────────────────────────────────────────────────────────
  // Every route below runs authenticate → authorize(workstation.*, scope) →
  // validate → handle → activity/audit. A caller without a workstation grant
  // (hr_admin, finance_admin) gets 403 here, not an empty list.
  app.use('/api/workstation', workstationRouter)
  app.use('/api/leads', leadsRouter)
  // Import / export / bulk first, so '/export' is not read as a client id.
  app.use('/api/clients', clientImportRouter)
  app.use('/api/clients', clientsRouter)
  // E-Invoice & E-Way Bill monitoring (E-INVOICE-EWAYBILL.md). Mounts on
  // /api/clients so the client-scoped paths (/:id/einvoice-ewb) sit next
  // to the sibling GST and EWB routes on clientsRouter.
  app.use('/api/clients', einvoiceEwbRouter)
  // Every document for one client, grouped into folders.
  app.use('/api/clients', clientFoldersRouter)
  // Interns ask an Admin for each client folder (folder-access-gate.ts).
  app.use('/api/folder-access', folderAccessRouter)
  app.use('/api/clients', clientMergeRouter)
  // Organization clients: overview, consolidated documents, org-level requests.
  app.use('/api/clients', organizationsRouter)
  app.use('/api/clients', clientShareLinkRouter)
  app.use('/api/services', servicesRouter)
  app.use('/api/service-catalog', serviceCatalogRouter)
  app.use('/api/follow-ups', followUpsRouter)
  // Incorporation Service — case management for company/LLP/firm formation.
  // Calls no external portal: every government fact it holds was recorded by
  // an employee and is attributed to them.
  // Registration Service — the ten registrations the firm files for clients.
  // Calls no portal: every government fact it holds was recorded by an
  // employee and is attributed to them.
  app.use('/api/registrations', registrationsRouter)
  // Partnership Firm Registration — per-client cases, checklist, documents.
  app.use('/api/partnership', forKind('PARTNERSHIP'), partnershipRouter)
  // LLP Registration — the same case engine with its own master checklist.
  app.use('/api/llp', forKind('LLP'), partnershipRouter)
  // GST Registration — the same case engine, its own master checklist. The
  // path is '-registration' to leave /api/gst for the GST Compliance module.
  app.use('/api/gst-registration', forKind('GST'), partnershipRouter)
  // GST return-cycle templates — same engine, no case flow yet (the
  // compliance module owns the per-period cases). Mounted so the shared
  // Checklist Template editor can read/write each return's master.
  app.use('/api/gstr1', forKind('GSTR1'), partnershipRouter)
  app.use('/api/gstr2b', forKind('GSTR2B'), partnershipRouter)
  app.use('/api/gstr3b', forKind('GSTR3B'), partnershipRouter)
  app.use('/api/private-limited', forKind('PRIVATE_LIMITED'), partnershipRouter)
  // Private Limited post-registration compliance (INC-20A, ADTC) — case screen + Dashboard.
  app.use('/api/post-registration-compliance', postRegistrationRouter)
  // NOT '/api/documents': that path already belongs to the HRMS
  // EmployeeDocument router mounted above, and Express matches the first
  // mount — so mounting here would shadow the Workstation list and silently
  // serve employee documents instead. §16 of the build prompt named
  // /api/documents/:id; the platform owns it, so client documents are
  // namespaced. /api/clients/:id/documents is unchanged and unambiguous.
  app.use('/api/client-documents', wsDocumentsRouter)
  app.use('/api/document-categories', documentCategoriesRouter)

  // ── Tools ──────────────────────────────────────────────────────────────
  app.use('/api/tools', toolsRouter)
  app.use('/api/tool-jobs', toolJobsRouter)
  app.use('/api/tool-documents', toolDocumentsRouter)

  // ── Audit Automation (submodule of Tools) ──────────────────────────────
  // Mount more-specific paths first so Express's prefix matching lands on
  // the right router — auditAutomationRouter has no /gst routes but its
  // prefix would still consume the path. The /tds mount was removed per
  // REPOTIC-MODULE.md §0 — TDS reconciliation lives in the TDS module now.
  app.use('/api/audit-automation/gst', gstRouter)
  app.use('/api/audit-automation', auditAutomationRouter)
  app.use('/api/repotic', repoticRouter)

  // ── Bookkeeping (native double-entry accounting, formerly Tally) ───────
  app.use('/api/bookkeeping', bookkeepingRouter)
  // Tally Export — bank statement rows out as a TallyPrime Excel file.
  // File generator only; no live Tally connection (docs/tally-export/README.md).
  app.use('/api/tally-export', tallyExportRouter)
  // Workstation → Task: assignment plus server-side work-time tracking.
  app.use('/api/tasks', tasksRouter)
  app.use('/api/quotations', quotationsRouter)
  // Invoice — Workstation → Invoice. Mounted beside Quotation on purpose:
  // the two are one pipeline, a priced proposal and the demand that follows.
  app.use('/api/invoices', invoicesRouter)
  app.use('/api/credit-notes', creditNotesRouter)
  app.use('/api/recurring-invoices', recurringInvoicesRouter)
  // HRMS → Payment summary: per-client paid / pending over those invoices.
  app.use('/api/payment-summary', paymentSummaryRouter)
  app.use('/api/engagement-letters', engagementRouter)
  // Engagement letters → Service master: standard services and their scope.
  app.use('/api/service-master', serviceMasterRouter)
  app.use('/api/audits', auditFilesRouter)
  app.use('/api/share', shareRouter)
  app.use('/api/workstation-docs', docsRouter)
  // Doc-template catalogue (POST-DELIVERY-CHANGES §D2 + §D3). Read-only
  // today; the Settings UI that drives writes lands with its own PR.
  app.use('/api/doc-templates', docTemplatesRouter)
  // Client compliance checklists (GST today). Master catalogue + client work.
  app.use('/api/checklists', checklistRouter)
  // GST compliance service (NOT the Tools reconciliation router above).
  app.use('/api/gst', gstComplianceRouter)
  // GST Filing: the filed return's acknowledgement file.
  app.use('/api/gst', gstAckRouter)
  // GST portal access — credentials record per GstProfile. Its own permission
  // codes gate view and reveal. GST-RETURNS-CASE-SCREEN §9-5.
  app.use('/api/gst-portal', gstPortalRouter)
  app.use('/api/tds-portal', tdsPortalRouter)
  app.use('/api/registration-credentials', registrationCredentialsRouter)
  app.use('/api/portal-autofill', portalAutofillRouter)
  app.use('/api/tds', tdsServiceRouter)
  app.use('/api/compliance', complianceRouter)
  app.use('/api/notices-register', noticesRegisterRouter)
  app.use('/api/dsc', dscRouter)
  app.use('/api/tds-recon', tdsReconRouter)
  app.use('/api/ais-recon', aisReconRouter)
  app.use('/api/eway-bills', ewayBillsRouter)
  // GST notices — upload + LLM-drafted reply. The /:clientId/notices list hangs
  // off the clients router so it reaches the same scope guards as other
  // client-scoped resources (einvoice, folders).
  app.use('/api/clients', clientNoticesRouter)
  app.use('/api/notices', noticesRouter)
  app.use('/api/integrations/ai', integrationsAiRouter)
  app.use('/api/integrations/payment-gateways', paymentGatewaysRouter)
  app.use('/api/data-protection', dataProtectionRouter)

  // ── Books ──────────────────────────────────────────────────────────────
  app.use('/api/books', booksRouter)

  // ── Zoho Payments (firm collections) ───────────────────────────────────
  // Management endpoints — the callback is already mounted above the
  // authenticate middleware.
  app.use('/api/zpay', zpayRouter)

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'No such endpoint.' } })
  })
  app.use(errorMiddleware)
  return app
}
