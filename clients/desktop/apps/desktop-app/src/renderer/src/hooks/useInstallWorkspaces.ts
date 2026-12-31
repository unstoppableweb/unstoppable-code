import { useAutomationScope } from '@/hooks/useAutomationScope';
import { toInstallWorkspaceOptions } from '@/lib/installWorkspaceOptions';

export function useInstallWorkspaces(): ReturnType<
  typeof toInstallWorkspaceOptions
> {
  const scope = useAutomationScope();
  return toInstallWorkspaceOptions(scope.projectsInContext);
}
