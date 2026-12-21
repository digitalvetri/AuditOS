/**
 * GST branches: one client may hold several GST registrations (GstProfile
 * rows, one marked isMain). Each is its own GST section — filings,
 * reminders, documents and checklist never mix — so anything shown or sent
 * for a branch names it, and the main registration reads as the client.
 */
export type BranchLike = { isMain?: boolean | null; branchName?: string | null; state?: string | null; gstin?: string | null }

/** "Bengaluru branch" for a branch; null for the main registration. */
export function branchLabel(p: BranchLike): string | null {
  if (p.isMain !== false) return null
  return p.branchName?.trim() || p.state?.trim() || 'Branch'
}

/** "ABC Pvt Ltd" for the main registration; "ABC Pvt Ltd — Bengaluru branch (29ABCDE1234F1Z5)" for a branch. */
export function gstClientName(companyName: string, p: BranchLike): string {
  const b = branchLabel(p)
  return b ? `${companyName} — ${b}${p.gstin ? ` (${p.gstin})` : ''}` : companyName
}
