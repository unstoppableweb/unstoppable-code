import { notFound, redirect } from 'next/navigation';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';

/**
 * MCP servers moved to Customize (CAN-8438): old links, App Advisor and the
 * settings.open action land there. The account layout keeps the session gate.
 */
export default function AccountMcpPage(): never {
  if (!isRemoteControlAvailable()) notFound();
  redirect(customizeManagementPath('mcp'));
}
