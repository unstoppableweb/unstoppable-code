import 'server-only';
import { requirePhoneSessionUser } from '@/lib/device-relay/phone-session';

export async function phoneViewerUser(
  request: Request,
): Promise<{ readonly id: number } | Response> {
  const user = await requirePhoneSessionUser(request);
  return user instanceof Response ? user : { id: user.id };
}
