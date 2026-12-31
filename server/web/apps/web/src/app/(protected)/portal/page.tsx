import { permanentRedirect } from 'next/navigation';

export default function PortalPage(): never {
  permanentRedirect('/chat');
}
