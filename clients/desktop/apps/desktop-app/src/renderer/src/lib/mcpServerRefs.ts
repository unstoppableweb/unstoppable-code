import type {
  RewriteMcpServerRefsRequest,
  RewriteMcpServerRefsResponse,
} from '@canopy/execution-engine/types/mcp-servers';
import { useProjectsStore } from '@/stores/projectsStore';

export async function pointRefsAt(
  from: RewriteMcpServerRefsRequest['from'],
  to: RewriteMcpServerRefsRequest['to'],
  retire?: RewriteMcpServerRefsRequest['retire'],
): Promise<RewriteMcpServerRefsResponse> {
  const result = await window.mcpServers.rewriteServerRefs({
    from,
    to,
    ...(retire ? { retire } : {}),
  });
  try {
    await useProjectsStore.getState().loadProjects({ silent: true });
  } catch {}
  return result;
}
