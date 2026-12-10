/**
 * PERMISSION MATRIX â€” the canonical, server-side source (Â§5).
 *
 * The React client carries an identical copy at src/platform/rbac/matrix.ts,
 * but that copy exists only to decide what to render. This file is the
 * security control: it is what `requirePermission` checks and what the seed
 * writes into the Role / Permission / RolePermission tables.
 *
 * Permission code convention: `<module>.<action>[.<qualifier>]`, paired with a
 * scope (self | department | organisation) at the call site.
 */

export type RoleCode = 'employee' | 'dept_manager' | 'hr_admin' | 'finance_admin' | 'md' | 'intern'
export type Scope = 'self' | 'department' | 'organisation'

export type PermissionCode =
  | 'profile.read' | 'profile.write.contact' | 'profile.write.employment'
  | 'employee.read' | 'employee.read.restricted' | 'employee.manage'
  | 'attendance.read' | 'attendance.check_in' | 'attendance.correct.request'
  | 'attendance.correct.approve' | 'attendance.manage'
  | 'leave.read' | 'leave.request' | 'leave.approve' | 'leave.manage'
  | 'payroll.view' | 'payroll.view.own' | 'payroll.run' | 'payroll.review'
  | 'payroll.approve' | 'payroll.process' | 'salary.manage'
  | 'expense.submit' | 'expense.approve' | 'expense.pay' | 'expense.manage'
  | 'accounts.read' | 'accounts.manage' | 'payments.manage'
  | 'document.read' | 'document.manage'
  | 'chat.participate' | 'chat.manage'
  | 'reports.hr' | 'reports.finance' | 'reports.all'
  | 'audit.read.hr' | 'audit.read.finance' | 'audit.read.all'
  | 'settings.manage'
  | 'clients.view_all'
  // Payment summary (HRMS): client invoices — paid, pending, instalments.
  | 'payment_summary.read' | 'payment_summary.manage'
  // â”€â”€ Workstation (AUDIT_OS_WORKSTATION.md Â§6) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Namespaced: `workstation.document.read` is CLIENT documents, never
  // EmployeeDocument. No Workstation code collides with an HRMS code.
  | 'workstation.access'
  | 'workstation.lead.read'
  | 'workstation.lead.manage'
  | 'workstation.lead.convert'
  | 'workstation.client.read'
  | 'workstation.client.manage'
  // Delete a client (soft delete, preserves history). Partner-tier only —
  // same reasoning as invoice.cancel (see modules.ts PARTNER_CODES). An
  // Admin signs off on removing a client; a Senior Associate marks them
  // inactive instead. Refused by the server if the client has any live
  // work (open invoices, services, cases, audits, share-links).
  | 'workstation.client.delete'
  | 'workstation.service.read'
  | 'workstation.service.manage'
  | 'workstation.followup.read'
  | 'workstation.followup.manage'
  | 'workstation.document.read'
  | 'workstation.document.manage'
  | 'workstation.document.verify'
  | 'workstation.registration.template.manage'
  | 'workstation.task.read'
  | 'workstation.task.manage'
  | 'workstation.task.report'
  | 'workstation.quotation.read'
  | 'workstation.quotation.manage'
  | 'workstation.invoice.read'
  | 'workstation.invoice.manage'
  // Issue / cancel a credit note and cancel a sent invoice (Senior Associate+);
  // record a refund (partner). Drafting and sending stay with invoice.manage.
  | 'workstation.invoice.credit'
  | 'workstation.invoice.cancel'
  | 'workstation.invoice.refund'
  | 'workstation.quotation.approve'
  | 'workstation.engagement.read'
  | 'workstation.engagement.manage'
  // Audit files (docs/audit-files/README.md): read, manage (create, edit,
  // prepare), review (review sign-off, clear notes), sign (sign and lock —
  // only the file's signing partner, checked in the route).
  | 'workstation.audit.read'
  | 'workstation.audit.manage'
  | 'workstation.audit.review'
  | 'workstation.audit.sign'
  | 'workstation.doc.read'
  | 'workstation.doc.manage'
  | 'workstation.gst.read'
  | 'workstation.gst.manage'
  // Compliance calendar, notices register, DSC register (docs/compliance/README.md).
  | 'workstation.compliance.read'
  | 'workstation.compliance.manage'
  // Firm-wide calendar changes: due-date extensions, (re)generating items for
  // every client and editing the statutory catalogue. Partners only.
  | 'workstation.compliance.firm'
  | 'workstation.notice.read'
  | 'workstation.notice.manage'
  | 'workstation.dsc.read'
  | 'workstation.dsc.manage'
  // GST portal credentials — own permission per GST-RETURNS-CASE-SCREEN
  // §5.3 / §9-5. `.view` shows the record with passwords masked; `.reveal`
  // decrypts one field at a time and writes an audit row per reveal.
  // Neither is implied by workstation.service.read — the intent is that
  // an operator can work a case without ever seeing credentials.
  | 'workstation.gst.portal.view'
  | 'workstation.gst.portal.reveal'
  | 'workstation.tds.portal.view'
  | 'workstation.tds.portal.reveal'
  | 'workstation.registration.portal.view'
  | 'workstation.registration.portal.reveal'
  // Add, change or delete a saved portal login (Senior Associate+).
  | 'workstation.gst.portal.manage'
  | 'workstation.tds.portal.manage'
  | 'workstation.registration.portal.manage'
  | 'workstation.eway.read'
  | 'workstation.eway.generate'
  | 'workstation.eway.cancel'

  // â”€â”€ Tools (Converters & Utilities) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // One code per tool (registry `permission`), plus module access and the
  // Documents view. Compliance converters carry a code already so flipping
  // a tool to `active` later never touches the matrix.
  | 'tools.access'
  | 'tools.documents.read'
  | 'tools.documents.manage'
  | 'tools.pdf_to_excel'
  | 'tools.excel_to_pdf'
  | 'tools.pdf_to_word'
  | 'tools.word_to_pdf'
  | 'tools.word_to_excel'
  | 'tools.excel_to_word'
  | 'tools.image_to_pdf'
  | 'tools.csv_to_excel'
  | 'tools.merge_pdf'
  | 'tools.split_pdf'
  | 'tools.compress_pdf'
  | 'tools.unlock_pdf'
  | 'tools.esign_pdf'
  | 'tools.pdf_editor'
  | 'tools.ocr_scan'
  | 'tools.gst_json_excel'
  | 'tools.bank_statement_to_excel'
  | 'tools.form_26as_to_excel'
  | 'tools.excel_to_tally_xml'
  | 'tools.tds_fvu_generator'
  | 'tools.invoice_to_einvoice_json'
  // â”€â”€ Audit Automation (AMENDMENT-02-REPOTIC-GAPS.md) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Submodule of Tools with its own pipeline (bank statement ingestion).
  | 'tools.audit_automation.access'
  | 'tools.audit_automation.bank.upload'
  | 'tools.audit_automation.bank.view'
  | 'tools.audit_automation.gst.upload'
  | 'tools.audit_automation.gst.view'
  | 'tools.audit_automation.tds.upload'
  | 'tools.audit_automation.tds.view'
  | 'tools.audit_automation.bookkeeping.access'
  | 'tools.audit_automation.bookkeeping.company.manage'
  | 'tools.audit_automation.bookkeeping.master.read'
  | 'tools.audit_automation.bookkeeping.master.manage'
  | 'tools.audit_automation.bookkeeping.voucher.read'
  | 'tools.audit_automation.bookkeeping.voucher.manage'
  | 'tools.audit_automation.bookkeeping.voucher.cancel'
  | 'tools.audit_automation.bookkeeping.report.read'
  | 'tools.audit_automation.bookkeeping.audit.read'
  | 'tools.audit_automation.bookkeeping.settings.manage'
  | 'tools.audit_automation.bookkeeping.data.manage'
  // Financial years: add one (Senior Associate+); close or reopen (partner).
  | 'tools.audit_automation.bookkeeping.year.manage'
  | 'tools.audit_automation.bookkeeping.year.close'

  // ── Books (docs/books-zoho/README.md) — Tools → Books, backed by Zoho Books.
  // Organisation scope only: a Zoho organisation has no per-user membership,
  // so a `self` grant would mean nothing narrower than the whole firm.
  // access = view · manage = create/edit, sync · accountant = delete, void,
  // payments, banking · settings = connect Zoho, activate/map orgs, taxes.
  | 'books.access'
  | 'books.manage'
  | 'books.settings'
  | 'books.reports'
  | 'books.accountant'
  // ── Integrations (Zoho Payments today) ──
  | 'integrations.access'

export interface Grant {
  permission: PermissionCode
  scope: Scope
}

export const MATRIX: Record<RoleCode, Grant[]> = {
  // Intern: no fine-grained template — live grants come from role modules
  // (rbac/modules.ts), written by the seed / setup-roles script.
  intern: [],
  employee: [
    { permission: 'profile.read', scope: 'self' },
    { permission: 'profile.write.contact', scope: 'self' },
    { permission: 'employee.read', scope: 'self' },
    { permission: 'attendance.read', scope: 'self' },
    { permission: 'attendance.check_in', scope: 'self' },
    { permission: 'attendance.correct.request', scope: 'self' },
    { permission: 'leave.read', scope: 'self' },
    { permission: 'leave.request', scope: 'self' },
    { permission: 'payroll.view.own', scope: 'self' },
    { permission: 'expense.submit', scope: 'self' },
    { permission: 'document.read', scope: 'self' },
    { permission: 'chat.participate', scope: 'organisation' },
    { permission: 'reports.hr', scope: 'self' },
    // Workstation: assignment-scoped. `self` here means "rows assigned
    // to me" â€” resolved by assignedClientIds(), never a post-fetch filter.
    { permission: 'workstation.access', scope: 'self' },
    { permission: 'workstation.task.read', scope: 'self' },
    { permission: 'workstation.quotation.read', scope: 'self' },
    { permission: 'workstation.quotation.manage', scope: 'self' },
    { permission: 'workstation.invoice.read', scope: 'self' },
    { permission: 'workstation.invoice.manage', scope: 'self' },
    { permission: 'workstation.engagement.read', scope: 'self' },
    { permission: 'workstation.engagement.manage', scope: 'self' },
    { permission: 'workstation.audit.read', scope: 'self' },
    { permission: 'workstation.audit.manage', scope: 'self' },
    { permission: 'workstation.doc.read', scope: 'self' },
    { permission: 'workstation.doc.manage', scope: 'self' },
    { permission: 'workstation.lead.read', scope: 'self' },
    { permission: 'workstation.lead.manage', scope: 'self' },
    { permission: 'workstation.client.read', scope: 'self' },
    { permission: 'workstation.service.read', scope: 'self' },
    { permission: 'workstation.service.manage', scope: 'self' },
    { permission: 'workstation.followup.read', scope: 'self' },
    { permission: 'workstation.followup.manage', scope: 'self' },
    { permission: 'workstation.document.read', scope: 'self' },
    { permission: 'workstation.document.manage', scope: 'self' },
    { permission: 'workstation.gst.read', scope: 'self' },
    { permission: 'workstation.gst.manage', scope: 'self' },
    { permission: 'workstation.compliance.read', scope: 'self' },
    { permission: 'workstation.compliance.manage', scope: 'self' },
    { permission: 'workstation.notice.read', scope: 'self' },
    { permission: 'workstation.notice.manage', scope: 'self' },
    { permission: 'workstation.dsc.read', scope: 'self' },
    { permission: 'workstation.dsc.manage', scope: 'self' },
    { permission: 'workstation.eway.read', scope: 'self' },
    { permission: 'workstation.eway.generate', scope: 'self' },
    // Tools: own documents only.
    { permission: 'tools.access', scope: 'self' },
    { permission: 'tools.documents.read', scope: 'self' },
    { permission: 'tools.documents.manage', scope: 'self' },
    { permission: 'tools.pdf_to_excel', scope: 'self' },
    { permission: 'tools.excel_to_pdf', scope: 'self' },
    { permission: 'tools.pdf_to_word', scope: 'self' },
    { permission: 'tools.word_to_pdf', scope: 'self' },
    { permission: 'tools.word_to_excel', scope: 'self' },
    { permission: 'tools.excel_to_word', scope: 'self' },
    { permission: 'tools.image_to_pdf', scope: 'self' },
    { permission: 'tools.csv_to_excel', scope: 'self' },
    { permission: 'tools.merge_pdf', scope: 'self' },
    { permission: 'tools.split_pdf', scope: 'self' },
    { permission: 'tools.compress_pdf', scope: 'self' },
    { permission: 'tools.unlock_pdf', scope: 'self' },
    { permission: 'tools.esign_pdf', scope: 'self' },
    { permission: 'tools.pdf_editor', scope: 'self' },
    { permission: 'tools.ocr_scan', scope: 'self' },
    { permission: 'tools.gst_json_excel', scope: 'self' },
    { permission: 'tools.bank_statement_to_excel', scope: 'self' },
    { permission: 'tools.form_26as_to_excel', scope: 'self' },
    { permission: 'tools.excel_to_tally_xml', scope: 'self' },
    { permission: 'tools.tds_fvu_generator', scope: 'self' },
    { permission: 'tools.invoice_to_einvoice_json', scope: 'self' },
    { permission: 'tools.audit_automation.access', scope: 'self' },
    { permission: 'tools.audit_automation.bank.upload', scope: 'self' },
    { permission: 'tools.audit_automation.bank.view', scope: 'self' },
    { permission: 'tools.audit_automation.gst.upload', scope: 'self' },
    { permission: 'tools.audit_automation.gst.view', scope: 'self' },
    { permission: 'tools.audit_automation.tds.upload', scope: 'self' },
    { permission: 'tools.audit_automation.tds.view', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.access', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.company.manage', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.master.read', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.master.manage', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.read', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.manage', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.cancel', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.report.read', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.audit.read', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.settings.manage', scope: 'self' },
    { permission: 'tools.audit_automation.bookkeeping.data.manage', scope: 'self' },
  ],
  dept_manager: [
    { permission: 'profile.read', scope: 'self' },
    { permission: 'profile.write.contact', scope: 'self' },
    { permission: 'employee.read', scope: 'department' },
    { permission: 'attendance.read', scope: 'department' },
    { permission: 'attendance.check_in', scope: 'self' },
    { permission: 'attendance.correct.request', scope: 'self' },
    { permission: 'attendance.correct.approve', scope: 'department' },
    { permission: 'leave.read', scope: 'department' },
    { permission: 'leave.request', scope: 'self' },
    { permission: 'leave.approve', scope: 'department' },
    { permission: 'payroll.view.own', scope: 'self' },
    { permission: 'expense.submit', scope: 'self' },
    { permission: 'expense.approve', scope: 'department' },
    { permission: 'document.read', scope: 'department' },
    { permission: 'chat.participate', scope: 'organisation' },
    { permission: 'reports.hr', scope: 'department' },
    { permission: 'clients.view_all', scope: 'organisation' },
    // Workstation: full operational access (Â§14 Operations Manager / MD).
    { permission: 'workstation.access', scope: 'organisation' },
    { permission: 'workstation.task.read', scope: 'organisation' },
    { permission: 'workstation.task.manage', scope: 'organisation' },
    { permission: 'workstation.task.report', scope: 'organisation' },
    { permission: 'workstation.quotation.read', scope: 'organisation' },
    { permission: 'workstation.quotation.manage', scope: 'organisation' },
    { permission: 'workstation.invoice.read', scope: 'organisation' },
    { permission: 'workstation.invoice.manage', scope: 'organisation' },
    { permission: 'workstation.engagement.read', scope: 'organisation' },
    { permission: 'workstation.engagement.manage', scope: 'organisation' },
    { permission: 'workstation.audit.read', scope: 'organisation' },
    { permission: 'workstation.audit.manage', scope: 'organisation' },
    { permission: 'workstation.audit.review', scope: 'organisation' },
    { permission: 'workstation.doc.read', scope: 'organisation' },
    { permission: 'workstation.doc.manage', scope: 'organisation' },
    { permission: 'workstation.quotation.approve', scope: 'organisation' },
    { permission: 'workstation.lead.read', scope: 'organisation' },
    { permission: 'workstation.lead.manage', scope: 'organisation' },
    { permission: 'workstation.lead.convert', scope: 'organisation' },
    { permission: 'workstation.client.read', scope: 'organisation' },
    { permission: 'workstation.client.manage', scope: 'organisation' },
    { permission: 'workstation.service.read', scope: 'organisation' },
    { permission: 'workstation.service.manage', scope: 'organisation' },
    { permission: 'workstation.followup.read', scope: 'organisation' },
    { permission: 'workstation.followup.manage', scope: 'organisation' },
    { permission: 'workstation.document.read', scope: 'organisation' },
    { permission: 'workstation.document.manage', scope: 'organisation' },
    { permission: 'workstation.document.verify', scope: 'organisation' },
    { permission: 'workstation.registration.template.manage', scope: 'organisation' },
    { permission: 'workstation.gst.read', scope: 'organisation' },
    { permission: 'workstation.gst.manage', scope: 'organisation' },
    { permission: 'workstation.compliance.read', scope: 'organisation' },
    { permission: 'workstation.compliance.manage', scope: 'organisation' },
    { permission: 'workstation.notice.read', scope: 'organisation' },
    { permission: 'workstation.notice.manage', scope: 'organisation' },
    { permission: 'workstation.dsc.read', scope: 'organisation' },
    { permission: 'workstation.dsc.manage', scope: 'organisation' },
    // Portal credentials — this role sees + reveals firm-wide. Junior
    // roles do not carry either grant by default; add them per-role when
    // the firm decides who fills at 6pm needs the OTP contact.
    { permission: 'workstation.gst.portal.view', scope: 'organisation' },
    { permission: 'workstation.gst.portal.reveal', scope: 'organisation' },
    { permission: 'workstation.tds.portal.view', scope: 'organisation' },
    { permission: 'workstation.tds.portal.reveal', scope: 'organisation' },
    { permission: 'workstation.registration.portal.view', scope: 'organisation' },
    { permission: 'workstation.registration.portal.reveal', scope: 'organisation' },
    { permission: 'workstation.eway.read', scope: 'organisation' },
    { permission: 'workstation.eway.generate', scope: 'organisation' },
    { permission: 'workstation.eway.cancel', scope: 'organisation' },
    // Tools: every document in the firm.
    { permission: 'tools.access', scope: 'organisation' },
    { permission: 'tools.documents.read', scope: 'organisation' },
    { permission: 'tools.documents.manage', scope: 'organisation' },
    { permission: 'tools.pdf_to_excel', scope: 'organisation' },
    { permission: 'tools.excel_to_pdf', scope: 'organisation' },
    { permission: 'tools.pdf_to_word', scope: 'organisation' },
    { permission: 'tools.word_to_pdf', scope: 'organisation' },
    { permission: 'tools.word_to_excel', scope: 'organisation' },
    { permission: 'tools.excel_to_word', scope: 'organisation' },
    { permission: 'tools.image_to_pdf', scope: 'organisation' },
    { permission: 'tools.csv_to_excel', scope: 'organisation' },
    { permission: 'tools.merge_pdf', scope: 'organisation' },
    { permission: 'tools.split_pdf', scope: 'organisation' },
    { permission: 'tools.compress_pdf', scope: 'organisation' },
    { permission: 'tools.unlock_pdf', scope: 'organisation' },
    { permission: 'tools.esign_pdf', scope: 'organisation' },
    { permission: 'tools.pdf_editor', scope: 'organisation' },
    { permission: 'tools.ocr_scan', scope: 'organisation' },
    { permission: 'tools.gst_json_excel', scope: 'organisation' },
    { permission: 'tools.bank_statement_to_excel', scope: 'organisation' },
    { permission: 'tools.form_26as_to_excel', scope: 'organisation' },
    { permission: 'tools.excel_to_tally_xml', scope: 'organisation' },
    { permission: 'tools.tds_fvu_generator', scope: 'organisation' },
    { permission: 'tools.invoice_to_einvoice_json', scope: 'organisation' },
    { permission: 'tools.audit_automation.access', scope: 'organisation' },
    { permission: 'tools.audit_automation.bank.upload', scope: 'organisation' },
    { permission: 'tools.audit_automation.bank.view', scope: 'organisation' },
    { permission: 'tools.audit_automation.gst.upload', scope: 'organisation' },
    { permission: 'tools.audit_automation.gst.view', scope: 'organisation' },
    { permission: 'tools.audit_automation.tds.upload', scope: 'organisation' },
    { permission: 'tools.audit_automation.tds.view', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.access', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.company.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.master.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.master.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.cancel', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.report.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.audit.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.settings.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.data.manage', scope: 'organisation' },
    // Books: every Zoho Books organisation the firm has activated.
    { permission: 'books.access', scope: 'organisation' },
    { permission: 'books.manage', scope: 'organisation' },
    { permission: 'books.settings', scope: 'organisation' },
    { permission: 'books.reports', scope: 'organisation' },
    { permission: 'books.accountant', scope: 'organisation' },
    // Review & approvals tier — no partner sign-off.
    // Invoice cancel is intentionally NOT here: cancelling a sent invoice is
    // a partner-only correction (see modules.ts PARTNER_CODES).
    { permission: 'workstation.invoice.credit', scope: 'organisation' },
    { permission: 'workstation.gst.portal.manage', scope: 'organisation' },
    { permission: 'workstation.tds.portal.manage', scope: 'organisation' },
    { permission: 'workstation.registration.portal.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.year.manage', scope: 'organisation' },
  ],
  hr_admin: [
    { permission: 'profile.read', scope: 'self' },
    { permission: 'profile.write.contact', scope: 'self' },
    { permission: 'profile.write.employment', scope: 'organisation' },
    { permission: 'employee.read', scope: 'organisation' },
    { permission: 'employee.manage', scope: 'organisation' },
    { permission: 'attendance.read', scope: 'organisation' },
    { permission: 'attendance.manage', scope: 'organisation' },
    { permission: 'attendance.correct.approve', scope: 'organisation' },
    { permission: 'leave.read', scope: 'organisation' },
    { permission: 'leave.manage', scope: 'organisation' },
    { permission: 'leave.approve', scope: 'organisation' },
    { permission: 'salary.manage', scope: 'organisation' },
    // Â§5 makes payroll.view separately grantable and off by default. The demo
    // seed grants it so HR can drive a run end to end; revoke it in Settings
    // to see the spec default.
    { permission: 'payroll.view', scope: 'organisation' },
    { permission: 'payroll.run', scope: 'organisation' },
    { permission: 'payroll.review', scope: 'organisation' },
    { permission: 'document.read', scope: 'organisation' },
    { permission: 'document.manage', scope: 'organisation' },
    { permission: 'chat.participate', scope: 'organisation' },
    { permission: 'reports.hr', scope: 'organisation' },
    { permission: 'audit.read.hr', scope: 'organisation' },
    { permission: 'settings.manage', scope: 'organisation' },
    { permission: 'clients.view_all', scope: 'organisation' },
    // Partner tier — Admin signs off on book corrections (invoice cancel /
    // refund, firm-level compliance). See modules.ts PARTNER_CODES.
    { permission: 'workstation.invoice.cancel', scope: 'organisation' },
    { permission: 'workstation.client.delete', scope: 'organisation' },
  ],
  finance_admin: [
    { permission: 'profile.read', scope: 'self' },
    { permission: 'profile.write.contact', scope: 'self' },
    // Â§5â€¡ â€” the restricted six-field projection, never a full employee read.
    { permission: 'employee.read.restricted', scope: 'organisation' },
    { permission: 'payroll.approve', scope: 'organisation' },
    { permission: 'payroll.process', scope: 'organisation' },
    { permission: 'payroll.view', scope: 'organisation' },
    { permission: 'expense.approve', scope: 'organisation' },
    { permission: 'expense.pay', scope: 'organisation' },
    { permission: 'accounts.manage', scope: 'organisation' },
    { permission: 'integrations.access', scope: 'organisation' },
    { permission: 'payments.manage', scope: 'organisation' },
    { permission: 'payment_summary.read', scope: 'organisation' },
    { permission: 'payment_summary.manage', scope: 'organisation' },
    { permission: 'chat.participate', scope: 'organisation' },
    { permission: 'reports.finance', scope: 'organisation' },
    { permission: 'audit.read.finance', scope: 'organisation' },
    // Books: the firm's accountants work every client's Zoho Books.
    { permission: 'books.access', scope: 'organisation' },
    { permission: 'books.manage', scope: 'organisation' },
    { permission: 'books.settings', scope: 'organisation' },
    { permission: 'books.reports', scope: 'organisation' },
    { permission: 'books.accountant', scope: 'organisation' },
  ],
  md: [
    { permission: 'profile.read', scope: 'self' },
    { permission: 'profile.write.contact', scope: 'self' },
    { permission: 'profile.write.employment', scope: 'organisation' },
    { permission: 'employee.read', scope: 'organisation' },
    { permission: 'employee.manage', scope: 'organisation' },
    { permission: 'attendance.read', scope: 'organisation' },
    { permission: 'attendance.manage', scope: 'organisation' },
    { permission: 'attendance.correct.approve', scope: 'organisation' },
    { permission: 'leave.read', scope: 'organisation' },
    { permission: 'leave.manage', scope: 'organisation' },
    { permission: 'leave.approve', scope: 'organisation' },
    { permission: 'salary.manage', scope: 'organisation' },
    { permission: 'payroll.run', scope: 'organisation' },
    { permission: 'payroll.review', scope: 'organisation' },
    { permission: 'payroll.approve', scope: 'organisation' },
    { permission: 'payroll.process', scope: 'organisation' },
    { permission: 'payroll.view', scope: 'organisation' },
    { permission: 'expense.submit', scope: 'self' },
    { permission: 'expense.approve', scope: 'organisation' },
    { permission: 'expense.pay', scope: 'organisation' },
    { permission: 'accounts.read', scope: 'organisation' },
    { permission: 'accounts.manage', scope: 'organisation' },
    { permission: 'integrations.access', scope: 'organisation' },
    { permission: 'payments.manage', scope: 'organisation' },
    { permission: 'payment_summary.read', scope: 'organisation' },
    { permission: 'payment_summary.manage', scope: 'organisation' },
    { permission: 'document.read', scope: 'organisation' },
    { permission: 'document.manage', scope: 'organisation' },
    { permission: 'chat.participate', scope: 'organisation' },
    { permission: 'chat.manage', scope: 'organisation' },
    { permission: 'reports.all', scope: 'organisation' },
    { permission: 'audit.read.all', scope: 'organisation' },
    { permission: 'settings.manage', scope: 'organisation' },
    { permission: 'clients.view_all', scope: 'organisation' },
    // Workstation: full operational access (Â§14 Operations Manager / MD).
    { permission: 'workstation.access', scope: 'organisation' },
    { permission: 'workstation.task.read', scope: 'organisation' },
    { permission: 'workstation.task.manage', scope: 'organisation' },
    { permission: 'workstation.task.report', scope: 'organisation' },
    { permission: 'workstation.quotation.read', scope: 'organisation' },
    { permission: 'workstation.quotation.manage', scope: 'organisation' },
    { permission: 'workstation.invoice.read', scope: 'organisation' },
    { permission: 'workstation.invoice.manage', scope: 'organisation' },
    { permission: 'workstation.engagement.read', scope: 'organisation' },
    { permission: 'workstation.engagement.manage', scope: 'organisation' },
    { permission: 'workstation.audit.read', scope: 'organisation' },
    { permission: 'workstation.audit.manage', scope: 'organisation' },
    { permission: 'workstation.audit.review', scope: 'organisation' },
    { permission: 'workstation.audit.sign', scope: 'organisation' },
    { permission: 'workstation.doc.read', scope: 'organisation' },
    { permission: 'workstation.doc.manage', scope: 'organisation' },
    { permission: 'workstation.quotation.approve', scope: 'organisation' },
    { permission: 'workstation.lead.read', scope: 'organisation' },
    { permission: 'workstation.lead.manage', scope: 'organisation' },
    { permission: 'workstation.lead.convert', scope: 'organisation' },
    { permission: 'workstation.client.read', scope: 'organisation' },
    { permission: 'workstation.client.manage', scope: 'organisation' },
    { permission: 'workstation.service.read', scope: 'organisation' },
    { permission: 'workstation.service.manage', scope: 'organisation' },
    { permission: 'workstation.followup.read', scope: 'organisation' },
    { permission: 'workstation.followup.manage', scope: 'organisation' },
    { permission: 'workstation.document.read', scope: 'organisation' },
    { permission: 'workstation.document.manage', scope: 'organisation' },
    { permission: 'workstation.document.verify', scope: 'organisation' },
    { permission: 'workstation.registration.template.manage', scope: 'organisation' },
    { permission: 'workstation.gst.read', scope: 'organisation' },
    { permission: 'workstation.gst.manage', scope: 'organisation' },
    { permission: 'workstation.compliance.read', scope: 'organisation' },
    { permission: 'workstation.compliance.manage', scope: 'organisation' },
    { permission: 'workstation.notice.read', scope: 'organisation' },
    { permission: 'workstation.notice.manage', scope: 'organisation' },
    { permission: 'workstation.dsc.read', scope: 'organisation' },
    { permission: 'workstation.dsc.manage', scope: 'organisation' },
    // Portal credentials — this role sees + reveals firm-wide. Junior
    // roles do not carry either grant by default; add them per-role when
    // the firm decides who fills at 6pm needs the OTP contact.
    { permission: 'workstation.gst.portal.view', scope: 'organisation' },
    { permission: 'workstation.gst.portal.reveal', scope: 'organisation' },
    { permission: 'workstation.tds.portal.view', scope: 'organisation' },
    { permission: 'workstation.tds.portal.reveal', scope: 'organisation' },
    { permission: 'workstation.registration.portal.view', scope: 'organisation' },
    { permission: 'workstation.registration.portal.reveal', scope: 'organisation' },
    { permission: 'workstation.eway.read', scope: 'organisation' },
    { permission: 'workstation.eway.generate', scope: 'organisation' },
    { permission: 'workstation.eway.cancel', scope: 'organisation' },
    // Tools: every document in the firm.
    { permission: 'tools.access', scope: 'organisation' },
    { permission: 'tools.documents.read', scope: 'organisation' },
    { permission: 'tools.documents.manage', scope: 'organisation' },
    { permission: 'tools.pdf_to_excel', scope: 'organisation' },
    { permission: 'tools.excel_to_pdf', scope: 'organisation' },
    { permission: 'tools.pdf_to_word', scope: 'organisation' },
    { permission: 'tools.word_to_pdf', scope: 'organisation' },
    { permission: 'tools.word_to_excel', scope: 'organisation' },
    { permission: 'tools.excel_to_word', scope: 'organisation' },
    { permission: 'tools.image_to_pdf', scope: 'organisation' },
    { permission: 'tools.csv_to_excel', scope: 'organisation' },
    { permission: 'tools.merge_pdf', scope: 'organisation' },
    { permission: 'tools.split_pdf', scope: 'organisation' },
    { permission: 'tools.compress_pdf', scope: 'organisation' },
    { permission: 'tools.unlock_pdf', scope: 'organisation' },
    { permission: 'tools.esign_pdf', scope: 'organisation' },
    { permission: 'tools.pdf_editor', scope: 'organisation' },
    { permission: 'tools.ocr_scan', scope: 'organisation' },
    { permission: 'tools.gst_json_excel', scope: 'organisation' },
    { permission: 'tools.bank_statement_to_excel', scope: 'organisation' },
    { permission: 'tools.form_26as_to_excel', scope: 'organisation' },
    { permission: 'tools.excel_to_tally_xml', scope: 'organisation' },
    { permission: 'tools.tds_fvu_generator', scope: 'organisation' },
    { permission: 'tools.invoice_to_einvoice_json', scope: 'organisation' },
    { permission: 'tools.audit_automation.access', scope: 'organisation' },
    { permission: 'tools.audit_automation.bank.upload', scope: 'organisation' },
    { permission: 'tools.audit_automation.bank.view', scope: 'organisation' },
    { permission: 'tools.audit_automation.gst.upload', scope: 'organisation' },
    { permission: 'tools.audit_automation.gst.view', scope: 'organisation' },
    { permission: 'tools.audit_automation.tds.upload', scope: 'organisation' },
    { permission: 'tools.audit_automation.tds.view', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.access', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.company.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.master.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.master.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.voucher.cancel', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.report.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.audit.read', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.settings.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.data.manage', scope: 'organisation' },
    // Books: every Zoho Books organisation the firm has activated.
    { permission: 'books.access', scope: 'organisation' },
    { permission: 'books.manage', scope: 'organisation' },
    { permission: 'books.settings', scope: 'organisation' },
    { permission: 'books.reports', scope: 'organisation' },
    { permission: 'books.accountant', scope: 'organisation' },
    // Role tiers (rbac/modules.ts): review & approvals, partner sign-off.
    { permission: 'workstation.invoice.credit', scope: 'organisation' },
    { permission: 'workstation.invoice.cancel', scope: 'organisation' },
    { permission: 'workstation.invoice.refund', scope: 'organisation' },
    { permission: 'workstation.client.delete', scope: 'organisation' },
    { permission: 'workstation.compliance.firm', scope: 'organisation' },
    { permission: 'workstation.gst.portal.manage', scope: 'organisation' },
    { permission: 'workstation.tds.portal.manage', scope: 'organisation' },
    { permission: 'workstation.registration.portal.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.year.manage', scope: 'organisation' },
    { permission: 'tools.audit_automation.bookkeeping.year.close', scope: 'organisation' },
  ],
}

const SCOPE_RANK: Record<Scope, number> = { self: 0, department: 1, organisation: 2 }

export function scopeSatisfies(granted: Scope, required: Scope): boolean {
  return SCOPE_RANK[granted] >= SCOPE_RANK[required]
}

/** Static check against the matrix. Used by the seed and by tests. */
export function matrixHasPermission(role: RoleCode, permission: PermissionCode, required: Scope = 'self'): boolean {
  return MATRIX[role].some((g) => g.permission === permission && scopeSatisfies(g.scope, required))
}

export const ALL_PERMISSION_CODES: PermissionCode[] = Array.from(
  new Set(Object.values(MATRIX).flatMap((grants) => grants.map((g) => g.permission))),
)

export const PERMISSION_DESCRIPTIONS: Record<string, string> = {
  'profile.read': 'View own profile',
  'profile.write.contact': 'Edit own contact details',
  'profile.write.employment': 'Edit employment fields on any profile',
  'employee.read': 'View the employee directory',
  'employee.read.restricted': 'View the finance projection of employees',
  'employee.manage': 'Create, edit and deactivate employees',
  'attendance.read': 'View attendance records',
  'attendance.check_in': 'Check in and out',
  'attendance.correct.request': 'Request an attendance correction',
  'attendance.correct.approve': 'Approve attendance corrections',
  'attendance.manage': 'Administer attendance',
  'leave.read': 'View leave records',
  'leave.request': 'Apply for leave',
  'leave.approve': 'Approve or reject leave',
  'leave.manage': 'Administer leave',
  'payroll.view': 'View payroll runs and salary figures',
  'payroll.view.own': 'View own payslips',
  'payroll.run': 'Create and calculate a payroll run',
  'payroll.review': 'Move a payroll run through review',
  'payroll.approve': 'Approve a payroll run',
  'payroll.process': 'Process a run: payments, ledger and payslips',
  'salary.manage': 'Read and update salary structures',
  'expense.submit': 'Raise an expense claim',
  'expense.approve': 'Approve or reject expenses',
  'expense.pay': 'Mark an expense reimbursed',
  'expense.manage': 'Administer expenses',
  'accounts.read': 'Read the internal ledger',
  'accounts.manage': 'Post contra entries to the ledger',
  'payments.manage': 'View and record payments',
  'document.read': 'View employee documents',
  'document.manage': 'Upload and delete employee documents',
  'chat.participate': 'Use group chats and direct messages',
  'chat.manage': 'Administer conversations',
  'reports.hr': 'Run HR reports',
  'reports.finance': 'Run finance reports',
  'reports.all': 'Run every report',
  'audit.read.hr': 'Read the HR audit log',
  'audit.read.finance': 'Read the finance audit log',
  'audit.read.all': 'Read the full audit log',
  'settings.manage': 'Manage organisation configuration',
  'clients.view_all': 'See every client, not only the clients assigned to them',
  'workstation.access': 'Open the Workstation module',
  'workstation.task.read': 'View tasks and their tracked work time',
  'workstation.quotation.read': 'View quotations',
  'workstation.quotation.manage': 'Create and edit quotations',
  'workstation.invoice.read': 'View invoices',
  'workstation.invoice.manage': 'Create, edit and send invoices; record payments; draft credit notes',
  'workstation.invoice.credit': 'Issue or cancel a credit note',
  'workstation.invoice.cancel': 'Cancel a sent invoice',
  'workstation.invoice.refund': 'Record or remove a refund to a client (TDS portion only with an explicit override)',
  'workstation.audit.read': 'View audit files, working papers, checklists and the UDIN register',
  'workstation.audit.manage': 'Create and edit audit files; prepare working papers and checklists',
  'workstation.audit.review': 'Review working papers and checklist items; clear review notes',
  'workstation.audit.sign': 'Approve client acceptance and sign an audit file; be named its signing partner',
  'workstation.quotation.approve': 'Mark a quotation accepted or rejected',
  'workstation.task.manage': 'Create, edit, assign, reassign and cancel tasks',
  'workstation.task.report': 'View task reports and employee work-time summaries',
  'workstation.lead.read': 'View leads',
  'workstation.lead.manage': 'Create and edit leads',
  'workstation.lead.convert': 'Convert a won lead into a client (at organisation scope: anyone’s lead, and reassign it)',
  'workstation.client.read': 'View clients',
  'workstation.client.manage': 'Create and edit clients',
  'workstation.client.delete': 'Delete a client (partner-tier correction; refused if any live work hangs off them)',
  'workstation.service.read': 'View client services',
  'workstation.service.manage': 'Assign and progress client services',
  'workstation.followup.read': 'View follow-ups',
  'workstation.followup.manage': 'Create, reschedule and complete follow-ups',
  'workstation.document.read': 'View client documents',
  'workstation.document.manage': 'Request and upload client documents',
  'workstation.document.verify': 'Verify or reject a client document',
  'workstation.registration.template.manage': 'Edit the master checklist a new registration case starts from',
  'workstation.gst.read': 'View GST profiles and filings',
  'workstation.gst.manage': 'Update GST filing status',
  'workstation.compliance.read': 'View the compliance calendar',
  'workstation.compliance.manage': 'Manage compliance obligations and items for assigned clients',
  'workstation.compliance.firm': 'Firm-wide calendar changes: due-date extensions, generating items, the statutory catalogue',
  'workstation.notice.read': 'View the notices register',
  'workstation.notice.manage': 'Record and update client notices',
  'workstation.dsc.read': 'View the DSC register',
  'workstation.dsc.manage': 'Manage the DSC register',
  'workstation.gst.portal.view': 'See a client’s GST portal credentials record (passwords stay masked)',
  'workstation.tds.portal.view': 'See a client’s TDS portal User ID (TAN) and whether a password is saved',
  'workstation.tds.portal.manage': 'Add, change or delete a client’s TDS portal login',
  'workstation.gst.portal.manage': 'Add or change a client’s GST portal / e-way bill / IRP login',
  'workstation.registration.portal.manage': 'Add, change or delete a client’s registration portal login',
  'workstation.tds.portal.reveal': 'Decrypt a client’s TDS portal password — writes an audit row per reveal',
  'workstation.registration.portal.view': 'See a client’s registration logins (MSME, Shops, IEC, PF, ESI, E-Invoice, E-Way Bill), passwords masked',
  'workstation.registration.portal.reveal': 'Decrypt a client’s registration portal password — writes an audit row per reveal',
  'workstation.gst.portal.reveal': 'Decrypt a portal / e-way bill / IRP password field — writes an audit row per reveal',
  'workstation.eway.read': 'View e-way bills',
  'workstation.eway.generate': 'Generate a (simulated) e-way bill',
  'workstation.eway.cancel': 'Cancel a (simulated) e-way bill',
  'tools.access': 'Open the Tools module',
  'tools.documents.read': 'View converted documents',
  'tools.documents.manage': 'Delete converted documents',
  'tools.pdf_to_excel': 'Use the PDF to Excel tool',
  'tools.excel_to_pdf': 'Use the Excel to PDF tool',
  'tools.pdf_to_word': 'Use the PDF to Word tool',
  'tools.word_to_pdf': 'Use the Word to PDF tool',
  'tools.word_to_excel': 'Use the Word to Excel tool',
  'tools.excel_to_word': 'Use the Excel to Word tool',
  'tools.image_to_pdf': 'Use the Image to PDF tool',
  'tools.csv_to_excel': 'Use the CSV to Excel tool',
  'tools.merge_pdf': 'Use the Merge PDF tool',
  'tools.split_pdf': 'Use the Split PDF tool',
  'tools.compress_pdf': 'Use the Compress PDF tool',
  'tools.unlock_pdf': 'Use the Unlock PDF tool',
  'tools.esign_pdf': 'Use the e-Sign PDF tool',
  'tools.pdf_editor': 'Use the PDF Editor tool',
  'tools.ocr_scan': 'Use the OCR Scan tool',
  'tools.gst_json_excel': 'Use the GST JSON â‡„ Excel tool',
  'tools.bank_statement_to_excel': 'Use the Bank Statement to Excel tool',
  'tools.form_26as_to_excel': 'Use the Form 26AS to Excel tool',
  'tools.excel_to_tally_xml': 'Use the Excel to Tally XML tool',
  'tools.tds_fvu_generator': 'Use the TDS Text/FVU Generator tool',
  'tools.invoice_to_einvoice_json': 'Use the Invoice to e-Invoice JSON tool',
  'tools.audit_automation.access': 'Open the Audit Automation submodule',
  'tools.audit_automation.bank.upload': 'Upload a bank statement for automated processing',
  'tools.audit_automation.bank.view': 'View bank-statement processing jobs',
  'tools.audit_automation.gst.upload': 'Upload GSTR-2B or Purchase Register and run reconciliation',
  'tools.audit_automation.gst.view': 'View GST reconciliation jobs and results',
  'tools.audit_automation.tds.upload': 'Upload Form 26AS or TDS books and run reconciliation',
  'tools.audit_automation.tds.view': 'View TDS reconciliation jobs and results',
  'tools.audit_automation.bookkeeping.access': 'Open the Tally accounting module',
  'tools.audit_automation.bookkeeping.company.manage': 'Create and edit Tally companies',
  'tools.audit_automation.bookkeeping.year.manage': 'Add a financial year to a Tally company',
  'tools.audit_automation.bookkeeping.year.close': 'Close or reopen a financial year',
  'tools.audit_automation.bookkeeping.master.read': 'View Tally groups and ledgers',
  'tools.audit_automation.bookkeeping.master.manage': 'Create, edit and delete Tally groups and ledgers',
  'books.access': 'View Books (Zoho Books) data',
  'books.manage': 'Create and edit Books records; run a sync',
  'books.settings': 'Connect Zoho Books, activate and map organisations, manage taxes',
  'books.reports': 'Run Books reports',
  'books.accountant': 'Delete and void, record payments, banking and reconciliation',
  'integrations.access': 'Open Integrations (Zoho Payments)',
  'payment_summary.read': 'View the payment summary — what each client has paid and owes',
  'payment_summary.manage': 'Record and remove client invoice payments from the payment summary',
}
