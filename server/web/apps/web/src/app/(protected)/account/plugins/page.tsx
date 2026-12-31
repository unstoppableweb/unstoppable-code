import { notFound, redirect } from 'next/navigation';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';

export default function AccountPluginsPage(): never {
  if (!isRemoteControlAvailable()) notFound();
  redirect(customizeManagementPath('active'));
}
