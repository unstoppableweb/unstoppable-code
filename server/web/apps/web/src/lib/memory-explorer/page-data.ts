import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  readMemoryExplorerPageAccess,
  type MemoryExplorerPageAccess,
} from '@/lib/settings/memory-page-data';

/**
 * The memory explorer pages' gate: resolves the request session and maps any
 * access failure to `notFound()`. The authorized read is shared with the
 * hosted settings endpoint through `readMemoryExplorerPageAccess`.
 */
export async function loadMemoryExplorerPageAccess(
  orgId: string,
): Promise<MemoryExplorerPageAccess> {
  const request = new Request('https://memory-explorer.internal', {
    headers: await headers(),
  });
  const session = await getCurrentSessionUser(request);
  if (!session.ok) {
    notFound();
  }
  const result = await readMemoryExplorerPageAccess(session.user.id, orgId);
  if (result.status !== 'ok') {
    notFound();
  }
  return result.data;
}
