/**
 * ACCESS TEMPLATES — named page sets for a role (Settings → Access
 * templates), picked per login when the employee is added or later on their
 * Page access tab. The page logic is in pages.ts (loginPageAccess).
 */
import type { AccessTemplate } from '@prisma/client'

/** Roles that can be given a template. */
export const ASSIGNABLE_TEMPLATE_ROLES: string[] = ['intern']

export function templateToApi(t: AccessTemplate) {
  return {
    id: t.id,
    role_code: t.roleCode,
    name: t.name,
    pages: t.pages,
    updated_at: t.updatedAt.toISOString(),
  }
}
