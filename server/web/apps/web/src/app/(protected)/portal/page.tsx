import { permanentRedirect } from 'next/navigation';

/**
 * `/portal` folded into the unified Chat tab (REG-2785). Remote control is now
 * one section of `/chat` alongside cloud workspaces, so the old route is a
 * permanent redirect — bookmarks, the desktop pairing hand-off, and any stale
 * link keep working.
 */
export default function PortalPage(): never {
  permanentRedirect('/chat');
}
