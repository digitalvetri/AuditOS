import { api } from '@/services/api';
import type {
  Department,
  Designation,
  ExpenseCategory,
  Holiday,
  LeaveType,
  Permission,
  Role,
  RoleCode,
  StatutoryRate,
  WorkLocation,
  WorkSchedule,
} from '@/data/models';
import type { Grant, Scope } from '@/platform/rbac/matrix';

export const settingsApi = {
  departments: {
    list: () => api.get<{ items: Department[] }>('/api/settings/departments'),
    create: (body: Partial<Department>) => api.post<{ department: Department }>('/api/settings/departments', body),
    patch: (id: string, body: Partial<Department>) => api.patch<{ department: Department }>(`/api/settings/departments/${id}`, body),
    delete: (id: string) => api.delete<{ ok: true }>(`/api/settings/departments/${id}`),
  },
  designations: {
    list: () => api.get<{ items: Designation[] }>('/api/settings/designations'),
    create: (body: Partial<Designation>) => api.post<{ designation: Designation }>('/api/settings/designations', body),
    patch: (id: string, body: Partial<Designation>) => api.patch<{ designation: Designation }>(`/api/settings/designations/${id}`, body),
    delete: (id: string) => api.delete<{ ok: true }>(`/api/settings/designations/${id}`),
  },
  workLocations: {
    list: () => api.get<{ items: WorkLocation[] }>('/api/settings/work-locations'),
    create: (body: Partial<WorkLocation>) => api.post<{ workLocation: WorkLocation }>('/api/settings/work-locations', body),
    patch: (id: string, body: Partial<WorkLocation>) => api.patch<{ workLocation: WorkLocation }>(`/api/settings/work-locations/${id}`, body),
  },
  workSchedules: {
    list: () => api.get<{ items: WorkSchedule[] }>('/api/settings/work-schedules'),
    patch: (id: string, body: Partial<Pick<WorkSchedule, 'standard_start' | 'standard_end' | 'late_grace_minutes' | 'half_day_hours' | 'break_minutes'>>) =>
      api.patch<{ schedule: WorkSchedule }>(`/api/settings/work-schedules/${id}`, body),
  },
  holidays: {
    list: () => api.get<{ items: Holiday[] }>('/api/settings/holidays'),
    create: (body: Partial<Holiday>) => api.post<{ holiday: Holiday }>('/api/settings/holidays', body),
    delete: (id: string) => api.delete<{ ok: true }>(`/api/settings/holidays/${id}`),
  },
  leaveTypes: {
    list: () => api.get<{ items: LeaveType[] }>('/api/settings/leave-types'),
    patch: (id: string, body: Partial<LeaveType>) => api.patch<{ leaveType: LeaveType }>(`/api/settings/leave-types/${id}`, body),
  },
  expenseCategories: {
    list: () => api.get<{ items: ExpenseCategory[] }>('/api/settings/expense-categories'),
    create: (body: Partial<ExpenseCategory>) => api.post<{ category: ExpenseCategory }>('/api/settings/expense-categories', body),
    patch: (id: string, body: Partial<ExpenseCategory>) => api.patch<{ category: ExpenseCategory }>(`/api/settings/expense-categories/${id}`, body),
  },
  statutoryRates: {
    list: () => api.get<{ items: StatutoryRate[] }>('/api/settings/statutory-rates'),
    supersede: (body: Partial<StatutoryRate>) => api.post<{ rate: StatutoryRate }>('/api/settings/statutory-rates', body),
    // A correction, not a change of rate — see the PATCH handler's note.
    correct: (id: string, body: { value?: string; effective_from?: string; notes?: string | null }) =>
      api.patch<{ rate: StatutoryRate }>(`/api/settings/statutory-rates/${id}`, body),
  },
  roles: {
    get: () => api.get<{
      roles: Role[];
      permissions: Permission[];
      matrix: Record<RoleCode, Grant[]>;
    }>('/api/settings/roles'),
    /** null scope revokes the grant. Any other scope grants or upserts it. */
    setGrant: (roleId: string, permissionCode: string, scope: Scope | null) =>
      api.put<{ role: Role; grant: Grant | null }>(
        `/api/settings/roles/${roleId}/permissions/${encodeURIComponent(permissionCode)}`,
        { scope },
      ),
    /** Module-level view: HRMS / Workstation / Tools / Integrations per role. */
    modules: () => api.get<RoleModulesResponse>('/api/settings/role-modules'),
    setModule: (roleId: string, module: ModuleCode, access: 'full' | 'none') =>
      api.put<{ role: Role; module: ModuleCode; access: 'full' | 'none' }>(
        `/api/settings/roles/${roleId}/modules/${module}`,
        { access },
      ),
    /** "Selected": the module's pages switched off for everyone with the role. */
    setModulePages: (roleId: string, module: ModuleCode, hiddenPages: string[]) =>
      api.put<{ module: ModuleCode; hidden_pages: string[] }>(
        `/api/settings/roles/${roleId}/modules/${module}/pages`,
        { hidden_pages: hiddenPages },
      ),
  },
};

export interface AccessTemplate {
  id: string;
  role_code: string;
  name: string;
  /** Page keys (backend src/platform/pages.ts) a login on it can open. */
  pages: string[];
  updated_at: string;
  login_count?: number;
}

export interface AccessTemplatesResponse {
  role: { id: string; code: string; name: string };
  role_grants: { permission: string; scope: 'self' | 'department' | 'organisation' }[];
  role_hidden_pages: string[];
  /** Every page a template can hold (never Settings). */
  switchable_pages: string[];
  templates: AccessTemplate[];
}

export const accessTemplatesApi = {
  list: (role = 'intern') => api.get<AccessTemplatesResponse>(`/api/settings/access-templates?role=${encodeURIComponent(role)}`),
  create: (body: { name: string; pages: string[]; role_code?: string }) => api.post<AccessTemplate>('/api/settings/access-templates', body),
  update: (id: string, body: { name: string; pages: string[] }) => api.put<AccessTemplate>(`/api/settings/access-templates/${id}`, body),
  remove: (id: string) => api.delete<{ id: string }>(`/api/settings/access-templates/${id}`),
};

export type ModuleCode = 'hrms' | 'workstation' | 'tools' | 'books' | 'books_edit' | 'approvals' | 'partner' | 'integrations';
export type ModuleAccess = 'full' | 'none' | 'partial' | 'selected';

export interface RoleModulesResponse {
  modules: { code: ModuleCode; name: string }[];
  roles: (Role & { modules: Record<ModuleCode, ModuleAccess>; hidden_pages: string[] })[];
  /** Page keys each module's "Selected" lists (platform/pages.ts). */
  pages: Record<ModuleCode, string[]>;
}
