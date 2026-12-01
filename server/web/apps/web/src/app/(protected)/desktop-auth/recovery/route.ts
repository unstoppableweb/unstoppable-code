import { NextResponse, type NextRequest } from 'next/server';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { getDesktopAuthCallbackCookieName } from '@/lib/desktop-auth-stash';
import { publicRoute } from '@/lib/observability/api-route';

export const POST = publicRoute(
  '(protected)/desktop-auth/recovery',
  async (request: NextRequest): Promise<Response> => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (
      typeof body !== 'object' ||
      body === null ||
      !('state' in body) ||
      typeof body.state !== 'string'
    ) {
      return Response.json({ error: 'Invalid request' }, { status: 400 });
    }

    const cookieName = getDesktopAuthCallbackCookieName(body.state);
    if (!cookieName) {
      return Response.json({ error: 'Invalid request' }, { status: 400 });
    }

    const response = NextResponse.json({ ok: true });
    response.cookies.set(cookieName, '', {
      httpOnly: true,
      maxAge: 0,
      path: '/desktop-auth',
      sameSite: 'lax',
      secure: getRequestOriginFromHeaders(request).protocol === 'https:',
    });
    return response;
  },
);
