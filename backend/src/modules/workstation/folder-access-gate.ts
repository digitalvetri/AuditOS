import { prisma } from '../../lib/prisma.js'
import { ApiError } from '../../lib/http.js'
import type { Session } from '../../platform/auth.js'

/**
 * INTERN FOLDER ACCESS — an Intern sees every folder of a client's Documents
 * locked until an Admin approves their request for that client + folder
 * (FolderAccessGrant). Only the Intern role is gated; everyone else is
 * unaffected. The gate is enforced here, on the server, for the listing,
 * opening, uploading and merging alike.
 */
export const GATED_ROLE = 'intern'

export const isGated = (session: Session) => session.roleCode === GATED_ROLE

export type FolderAccessStatus = 'pending' | 'approved' | 'rejected' | 'revoked'

/** folderKey → status of the caller's request, for one client. Null when not gated. */
export async function folderStatuses(session: Session, clientId: string): Promise<Map<string, FolderAccessStatus> | null> {
  if (!isGated(session)) return null
  if (!session.employeeId) return new Map()
  const rows = await prisma.folderAccessGrant.findMany({
    where: { employeeId: session.employeeId, clientId },
    select: { folderKey: true, status: true },
  })
  return new Map(rows.map((r) => [r.folderKey, r.status as FolderAccessStatus]))
}

const locked = () => ApiError.forbidden('This folder is locked. Request access from an Admin.')

/** Throws unless the caller may use this folder of this client. */
export async function assertFolderOpen(session: Session, clientId: string, folderKey: string) {
  const statuses = await folderStatuses(session, clientId)
  if (statuses && statuses.get(folderKey) !== 'approved') throw locked()
}

/**
 * Throws unless every item lies in a folder the caller may use. `folders`
 * is the caller's own folder listing for the client (it says which folder
 * holds each item).
 */
export async function assertItemsOpen(
  session: Session,
  clientId: string,
  folders: { key: string; items: { source: string; id: string }[] }[],
  items: { source: string; ref: string }[],
) {
  const statuses = await folderStatuses(session, clientId)
  if (!statuses) return
  for (const it of items) {
    const home = folders.find((f) => f.items.some((i) => i.source === it.source && i.id === it.ref))
    if (!home || statuses.get(home.key) !== 'approved') throw locked()
  }
}
