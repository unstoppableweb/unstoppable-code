import type { ServicePlatform } from './backend';
import { serviceMemberNames, type ServiceHost } from './host';
import { checkServiceSource, serviceSourceAt } from './install-tree';
import { serviceVersionName } from './layout';
import { sameFolder } from './registration';

export async function canInstallService(
  host: ServiceHost,
  { manager }: ServicePlatform,
): Promise<boolean> {
  const { buildVersion, source } = host;
  if (
    !host.packaged ||
    source === undefined ||
    buildVersion === undefined ||
    serviceVersionName(buildVersion) === undefined ||
    host.dataOverride()
  )
    return false;
  const refusal = await checkServiceSource(
    serviceSourceAt(source, host.os),
    serviceMemberNames(host),
  );
  if (refusal !== null) return false;
  const preflight = await manager.preflight();
  return (
    preflight.kind === 'ready' &&
    (preflight.home === undefined ||
      (await sameFolder(preflight.home, host.home)))
  );
}
