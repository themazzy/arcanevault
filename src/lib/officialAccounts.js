import { useQuery } from '@tanstack/react-query'
import { sb } from './supabase'

// Accounts run by Deckloom itself (public.official_accounts), which get the
// Deckloom badge. The list is one or two rows, changes by hand, and is
// readable signed out, so it is fetched once and cached for the session.
// A failed fetch shows no badge rather than an error: the badge is a label,
// not a gate.

export const OFFICIAL_ACCOUNTS_KEY = ['officialAccounts']

export async function fetchOfficialAccounts() {
  const { data, error } = await sb.from('official_accounts').select('user_id, label')
  if (error) throw error
  return data || []
}

export function toOfficialLabelMap(rows) {
  return new Map((rows || []).filter(r => r?.user_id).map(r => [r.user_id, r.label || 'Deckloom']))
}

const EMPTY = new Map()

/** Map of official user id -> badge label. Empty until loaded or on failure. */
export function useOfficialAccounts() {
  const { data } = useQuery({
    queryKey: OFFICIAL_ACCOUNTS_KEY,
    queryFn: fetchOfficialAccounts,
    select: toOfficialLabelMap,
    staleTime: 6 * 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    retry: 1,
  })
  return data || EMPTY
}
