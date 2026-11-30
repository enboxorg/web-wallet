/**
 * Hook for fetching installed modules for a DID.
 *
 * Safe to call when the wallet is locked — the query is disabled
 * until the agent is available (needed by connect approval pages,
 * which can render before onboarding completes).
 */

import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth-store';
import { queryKeys } from '../queries/query-keys';
import { fetchModules } from '../queries/identity-queries';

export function useModules(did: string) {
  const agent = useAuthStore((s) => s.agent);

  return useQuery({
    queryKey: queryKeys.identities.modules(did),
    queryFn: () => fetchModules(agent!, did),
    enabled: !!did && !!agent,
  });
}
