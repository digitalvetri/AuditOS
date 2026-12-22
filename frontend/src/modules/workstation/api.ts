import { api } from '@/services/api';
import type {
  CalendarEvent,
  ClientContact,
  Activity, AssignableEmployee, ClientDetail, ClientDocument, ClientListItem,
  ClientService, DashboardResponse, DocumentCategory, EwayResponse, FollowUp,
  GstBranch, GstProfile, Lead, ListResponse, SearchResponse, ServiceCatalogItem, Task,
  TeamGridResponse,
  ClientDocumentFolders, OrganizationDocuments, OrganizationOverview,
  ClientShareLink, ClientPortalDocuments,
} from './types';

/**
 * The Workstation API client.
 *
 * Every call goes through the one swappable adapter in services/api.ts, so
 * these functions are identical whether MSW is intercepting or Express is
 * answering — no branch, no second implementation.
 *
 * Query strings are built with URLSearchParams and empty values dropped, so
 * an unset filter never reaches the server as `?status=` and get treated as a
 * literal empty status.
 */
function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === '') continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export interface LeadFilters {
  lead_type?: 'individual' | 'organization';
  status?: string;
  service_id?: string;
  employee_id?: string;
  q?: string;
}

export interface ClientFilters {
  q?: string;
  status?: string;
  account_manager_id?: string;
  service_id?: string;
  pending_documents?: boolean;
  /** The clients under one organization. */
  organization_id?: string;
  kind?: 'organization' | 'member' | 'standalone';
}

export interface ServiceFilters {
  status?: string;
  service_id?: string;
  client_id?: string;
  employee_id?: string;
  due?: 'overdue' | 'soon';
}

export interface FollowUpFilters {
  range?: 'today' | 'upcoming' | 'overdue';
  status?: string;
  employee_id?: string;
  client_id?: string;
  lead_id?: string;
}

export interface DocumentFilters {
  client_id?: string;
  category_id?: string;
  status?: string;
  financial_year?: string;
}

export interface CreateLeadInput {
  lead_type: 'individual' | 'organization';
  name: string;
  contact_person?: string;
  contact_number: string;
  service_id: string;
  price_quoted: number;
  /** Not asked on the form: the server makes the creator the owner. */
  assigned_employee_id?: string;
  email?: string;
  notes?: string;
}

export interface ConvertLeadInput {
  company_name: string;
  contact_person: string;
  contact_number: string;
  email?: string;
  gstin?: string;
  pan?: string;
  account_manager_id: string;
  secondary_manager_id?: string;
  due_date?: string;
  /** Organization leads: the label used to name its clients. */
  short_name?: string;
}

export const workstationApi = {
  // ── Dashboard + search ──────────────────────────────────────────────────
  dashboard: () => api.get<DashboardResponse>('/api/workstation/dashboard'),
  search: (q: string) => api.get<SearchResponse>(`/api/workstation/search${qs({ q })}`),
  assignableEmployees: () =>
    api.get<ListResponse<AssignableEmployee>>('/api/workstation/assignable-employees'),

  // ── Catalog ─────────────────────────────────────────────────────────────
  serviceCatalog: () => api.get<ListResponse<ServiceCatalogItem>>('/api/service-catalog'),
  documentCategories: () => api.get<ListResponse<DocumentCategory>>('/api/document-categories'),

  // ── Leads ───────────────────────────────────────────────────────────────
  listLeads: (f: LeadFilters = {}) => api.get<ListResponse<Lead>>(`/api/leads${qs({ ...f })}`),
  getLead: (id: string) => api.get<Lead>(`/api/leads/${id}`),
  leadActivity: (id: string) => api.get<ListResponse<Activity>>(`/api/leads/${id}/activity`),
  createLead: (input: CreateLeadInput) => api.post<Lead>('/api/leads', input),
  updateLead: (id: string, patch: Record<string, unknown>) => api.patch<Lead>(`/api/leads/${id}`, patch),
  convertLead: (id: string, input: ConvertLeadInput) =>
    api.post<{ client: ClientDetail; lead_id: string }>(`/api/leads/${id}/convert`, input),

  // ── Clients ─────────────────────────────────────────────────────────────
  listClients: (f: ClientFilters = {}) =>
    api.get<ListResponse<ClientListItem>>(`/api/clients${qs({ ...f })}`),
  getClient: (id: string) => api.get<ClientDetail>(`/api/clients/${id}`),
  createClient: (input: Record<string, unknown>) => api.post<ClientDetail>('/api/clients', input),
  updateClient: (id: string, patch: Record<string, unknown>) =>
    api.patch<ClientDetail>(`/api/clients/${id}`, patch),
  clientActivity: (id: string) => api.get<ListResponse<Activity>>(`/api/clients/${id}/activity`),
  /** Soft-delete a client. Partner-tier only; refused if any live work hangs off them. */
  deleteClient: (id: string, reason: string) =>
    api.post<{ id: string; deleted: boolean }>(`/api/clients/${id}/delete`, { reason }),
  // Contacts. The primary contact is the client's own contact details.
  clientContacts: (clientId: string) => api.get<ListResponse<ClientContact>>(`/api/clients/${clientId}/contacts`),
  addClientContact: (clientId: string, input: Record<string, unknown>) =>
    api.post<ClientContact>(`/api/clients/${clientId}/contacts`, input),
  updateClientContact: (clientId: string, id: string, patch: Record<string, unknown>) =>
    api.patch<ClientContact>(`/api/clients/${clientId}/contacts/${id}`, patch),
  removeClientContact: (clientId: string, id: string) =>
    api.delete<{ id: string; deleted: boolean }>(`/api/clients/${clientId}/contacts/${id}`),
  clientTasks: (id: string) => api.get<ListResponse<Task>>(`/api/clients/${id}/tasks`),

  // ── Services ────────────────────────────────────────────────────────────
  listServices: (f: ServiceFilters = {}) =>
    api.get<ListResponse<ClientService>>(`/api/services${qs({ ...f })}`),
  /**
   * The Team grid — employees × status counts, scoped the same way as
   * listServices. `service_id` and `due` narrow both the counts and the links
   * so a drill-in stays in step.
   */
  teamGrid: (f: Pick<ServiceFilters, 'service_id' | 'due'> = {}) =>
    api.get<TeamGridResponse>(`/api/services/by-employee${qs({ ...f })}`),
  clientServices: (clientId: string) =>
    api.get<ListResponse<ClientService>>(`/api/clients/${clientId}/services`),
  addClientService: (clientId: string, input: Record<string, unknown>) =>
    api.post<ClientService>(`/api/clients/${clientId}/services`, input),
  /** Tick several services at once; services the client already has live are skipped. */
  addClientServices: (clientId: string, input: { service_ids: string[]; due_date?: string; notes?: string; filing_frequency?: string }) =>
    api.post<{ items: ClientService[]; skipped: { service_id: string; service_name: string }[] }>(`/api/clients/${clientId}/services`, input),
  updateService: (id: string, patch: Record<string, unknown>) =>
    api.patch<ClientService>(`/api/services/${id}`, patch),
  /** Take a service off the client. Refused (409) while open tasks, cases or invoices hang off it. */
  removeService: (id: string) => api.delete<{ id: string }>(`/api/services/${id}`),

  // ── Follow-ups ──────────────────────────────────────────────────────────
  /** Follow-ups, task due dates and compliance due dates the caller can see, by IST day. */
  calendar: (from: string, to: string) =>
    api.get<{ from: string; to: string; items: CalendarEvent[]; count: number }>(`/api/workstation/calendar${qs({ from, to })}`),
  listFollowUps: (f: FollowUpFilters = {}) =>
    api.get<ListResponse<FollowUp>>(`/api/follow-ups${qs({ ...f })}`),
  createFollowUp: (input: Record<string, unknown>) => api.post<FollowUp>('/api/follow-ups', input),
  updateFollowUp: (id: string, patch: Record<string, unknown>) =>
    api.patch<FollowUp>(`/api/follow-ups/${id}`, patch),
  completeFollowUp: (id: string, completion_notes?: string) =>
    api.post<FollowUp>(`/api/follow-ups/${id}/complete`, { completion_notes }),

  // ── Documents ───────────────────────────────────────────────────────────
  listDocuments: (f: DocumentFilters = {}) =>
    api.get<ListResponse<ClientDocument>>(`/api/client-documents${qs({ ...f })}`),
  clientDocuments: (clientId: string) =>
    api.get<ListResponse<ClientDocument>>(`/api/clients/${clientId}/documents`),
  requestDocument: (clientId: string, input: Record<string, unknown>) =>
    api.post<ClientDocument>(`/api/clients/${clientId}/documents`, input),
  updateDocument: (id: string, patch: Record<string, unknown>) =>
    api.patch<ClientDocument>(`/api/client-documents/${id}`, patch),
  /** Soft delete: the document goes to Recently Deleted and can be restored. */
  deleteDocument: (id: string) => api.delete<{ id: string; deleted_at: string }>(`/api/client-documents/${id}`),
  /** To another folder (category_id) and/or another client (client_id). */
  moveDocument: (id: string, to: { category_id?: string; client_id?: string }) =>
    api.post<ClientDocument>(`/api/client-documents/${id}/move`, to),
  copyDocument: (id: string, to: { category_id?: string; client_id?: string; name?: string }) =>
    api.post<ClientDocument>(`/api/client-documents/${id}/copy`, to),
  deletedDocuments: (clientId: string) =>
    api.get<ListResponse<ClientDocument & { deleted_at: string }>>(`/api/client-documents/deleted${qs({ client_id: clientId })}`),
  restoreDocument: (id: string) => api.post<ClientDocument>(`/api/client-documents/${id}/restore`, {}),
  /** Soft-delete: the row moves to Recently Deleted; a nightly job purges after 30 days. */
  deleteClientDocument: (id: string) =>
    api.delete<{ id: string; deleted_at: string }>(`/api/client-documents/${id}`),
  /** Move to another folder and/or another client. At least one of the two is required. */
  moveClientDocument: (id: string, to: { category_id?: string; client_id?: string }) =>
    api.post<ClientDocument>(`/api/client-documents/${id}/move`, to),
  /** Duplicate — same client or cross-client. `name` overrides the "(copy)" suffix. */
  copyClientDocument: (id: string, to: { name?: string; category_id?: string; client_id?: string }) =>
    api.post<ClientDocument>(`/api/client-documents/${id}/copy`, to),
  verifyDocument: (id: string, approve: boolean, rejection_reason?: string) =>
    api.post<ClientDocument>(`/api/client-documents/${id}/verify`, { approve, rejection_reason }),
  /** A new version always carries the file. `document_date` is the date printed on it. */
  uploadDocumentFile: (id: string, file: File, fields: { notes?: string; version?: number; document_date?: string } = {}) => {
    const form = new FormData();
    form.append('file', file);
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== '') form.append(k, String(v));
    return api.postForm<ClientDocument>(`/api/client-documents/${id}/versions`, form);
  },
  uploadToFolder: (clientId: string, folderKey: string, file: File, name?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (name) form.append('name', name);
    return api.postForm<{ id: string; name: string; folder: string }>(
      `/api/clients/${clientId}/document-folders/${encodeURIComponent(folderKey)}/upload`, form,
    );
  },
  /** Several of a client's documents as one PDF. Returns the file itself. */
  mergeClientDocuments: async (clientId: string, items: { source: string; ref: string }[], title?: string) => {
    const res = await fetch(`/api/clients/${clientId}/document-folders/merge`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, title }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new Error(j?.error?.message ?? `Merge failed (${res.status}).`);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'combined.pdf';
    return { blob: await res.blob(), fileName: name, skipped: Number(res.headers.get('X-Merged-Skipped') ?? 0) };
  },
  clientDocumentFolders: (clientId: string) =>
    api.get<ClientDocumentFolders>(`/api/clients/${clientId}/document-folders`),
  // ── Organizations ───────────────────────────────────────────────────────
  organizationOverview: (id: string) => api.get<OrganizationOverview>(`/api/clients/${id}/organization`),
  organizationDocuments: (id: string, type?: string) =>
    api.get<OrganizationDocuments>(`/api/clients/${id}/organization/documents${qs({ type })}`),
  /** Save the merged file into Organization Documents. */
  mergeOrganizationDocumentsToStore: (id: string, items: { client_id: string; source: string; ref: string }[], title: string) =>
    api.post<{ document_id: string; name: string; pages: number; skipped: number; source_clients: string[] }>(
      `/api/clients/${id}/organization/documents/merge`, { items, title, store: true },
    ),
  /** The merged file as a download, not saved. */
  mergeOrganizationDocumentsToFile: async (id: string, items: { client_id: string; source: string; ref: string }[], title: string) => {
    const res = await fetch(`/api/clients/${id}/organization/documents/merge`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, title, store: false }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new Error(j?.error?.message ?? `Merge failed (${res.status}).`);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'combined.pdf';
    return { blob: await res.blob(), fileName: name, skipped: Number(res.headers.get('X-Merged-Skipped') ?? 0) };
  },
  /** A file received against an organization request, stored for the organization or one of its clients. */
  receiveOrganizationRequest: (orgId: string, requestId: string, file: File, clientId: string) => {
    const form = new FormData();
    form.append('file', file);
    form.append('client_id', clientId);
    return api.postForm<{ document_id: string; stored_for: { client_id: string; client_name: string } }>(
      `/api/clients/${orgId}/organization/requests/${requestId}/receive`, form,
    );
  },

  // ── Client document link (the client's live, read-only Documents view) ──
  clientShareLink: (clientId: string) => api.get<ClientShareLink | null>(`/api/clients/${clientId}/share-link`),
  createClientShareLink: (clientId: string) => api.post<ClientShareLink>(`/api/clients/${clientId}/share-link`, {}),
  pauseClientShareLink: (clientId: string) => api.delete<ClientShareLink>(`/api/clients/${clientId}/share-link`),
  resumeClientShareLink: (clientId: string) => api.post<ClientShareLink>(`/api/clients/${clientId}/share-link/resume`, {}),
  /** Public — no login. `visit` counts this load as a view. */
  clientPortal: (token: string, visit = false) =>
    api.get<ClientPortalDocuments>(`/api/client-portal/${encodeURIComponent(token)}${visit ? '?visit=1' : ''}`),
  clientPortalFileUrl: (token: string, source: string, ref: string, download = false) =>
    `/api/client-portal/${encodeURIComponent(token)}/open${qs({ source, ref, download: download ? 1 : undefined })}`,
  /** Every available file (or one folder's) as a ZIP. */
  clientPortalZipUrl: (token: string, folder?: string) =>
    `/api/client-portal/${encodeURIComponent(token)}/zip${qs({ folder })}`,
  openClientDocument: (clientId: string, source: string, ref: string) =>
    api.get<{ url: string; expires_at: string }>(
      `/api/clients/${clientId}/document-folders/open${qs({ source, ref })}`,
    ),
  documentLink: (id: string, version: number) =>
    api.get<{ url: string; expires_at: string }>(`/api/client-documents/${id}/versions/${version}/link`),

  // ── GST ─────────────────────────────────────────────────────────────────
  clientGst: (clientId: string, gstProfileId?: string) =>
    api.get<GstProfile | null>(`/api/clients/${clientId}/gst${gstProfileId ? `?gst_profile_id=${encodeURIComponent(gstProfileId)}` : ''}`),
  addGstBranch: (clientId: string, body: { branch_name: string; gstin: string; state?: string; filing_frequency: string }) =>
    api.post<GstBranch>(`/api/clients/${clientId}/gst/branches`, body),
  updateGstBranch: (clientId: string, profileId: string, body: Partial<{ branch_name: string; state: string; filing_frequency: string; active: boolean }>) =>
    api.patch<GstBranch>(`/api/clients/${clientId}/gst/branches/${profileId}`, body),

  // ── E-way (simulated) ───────────────────────────────────────────────────
  clientEway: (clientId: string) => api.get<EwayResponse>(`/api/clients/${clientId}/eway`),
  generateEway: (clientId: string, input: Record<string, unknown>) =>
    api.post<EwayBillResponse>(`/api/clients/${clientId}/eway/generate`, input),
  /** Firm-wide register — every client the caller may see, newest first. */
  listEwayBills: (f: { client_id?: string; status?: string; limit?: number } = {}) =>
    api.get<{
      items: (EwayBillResponse & { client_name: string | null; client_code: string | null })[];
      count: number;
      connection: { status: string; is_simulated: boolean; notice: string };
    }>(`/api/eway-bills${qs({ ...f })}`),
};

type EwayBillResponse = EwayResponse['items'][number];
