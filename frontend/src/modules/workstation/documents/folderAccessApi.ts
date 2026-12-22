import { api } from '@/services/api';

/** Intern folder access (backend workstation/folder-access.routes.ts). */
export type FolderAccessStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

export interface FolderAccessRow {
  id: string;
  employee_id: string; employee_name: string; employee_code: string;
  client_id: string; client_name: string; client_code: string;
  folder_key: string; folder_label: string;
  status: FolderAccessStatus;
  reason: string | null;
  requested_at: string;
  decided_by: string | null; decided_at: string | null; decision_note: string | null;
}

const qs = (p: Record<string, string | undefined>) => {
  const s = new URLSearchParams(Object.entries(p).filter((e): e is [string, string] => !!e[1])).toString();
  return s ? `?${s}` : '';
};

export const folderAccessApi = {
  request: (client_id: string, folder_key: string, reason: string) =>
    api.post<FolderAccessRow>('/api/folder-access/request', { client_id, folder_key, reason }),
  list: (f: { status?: FolderAccessStatus | 'all'; employee_id?: string } = {}) =>
    api.get<{ items: FolderAccessRow[]; pending: number }>(`/api/folder-access${qs(f)}`),
  grant: (employee_id: string, client_id: string, folder_key: string) =>
    api.post<FolderAccessRow>('/api/folder-access/grant', { employee_id, client_id, folder_key }),
  approve: (id: string) => api.post<FolderAccessRow>(`/api/folder-access/${id}/approve`, {}),
  reject: (id: string, note?: string) => api.post<FolderAccessRow>(`/api/folder-access/${id}/reject`, { note }),
  revoke: (id: string) => api.post<FolderAccessRow>(`/api/folder-access/${id}/revoke`, {}),
};

export const STATUS_LABEL: Record<FolderAccessStatus, string> = {
  pending: 'Waiting', approved: 'Access on', rejected: 'Rejected', revoked: 'Turned off',
};
