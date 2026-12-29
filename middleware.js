import { NextResponse } from 'next/server';
import { verifySessionToken, SESSION_COOKIE_NAME } from './lib/sessions';
import { tabKeyForPath } from './lib/permissions';

export async function middleware(request) {
  const { pathname } = request.nextUrl;
  const isPublic =
    pathname === '/' ||
    pathname === '/login' ||
    pathname === '/home' ||
    pathname.startsWith('/api/auth/login') ||
    pathname.startsWith('/_next') ||
    pathname.startsWith('/fonts') ||
    pathname.startsWith('/logo') ||
    pathname.startsWith('/favicon');

  // Public read-only product data (Home page is open to everyone):
  // the catalog list and product photos. Everything else stays gated.
  const isPublicGet =
    request.method === 'GET' &&
    (pathname === '/api/catalog' ||
      (pathname.startsWith('/api/items/') && pathname.endsWith('/image')));

  if (isPublic || isPublicGet) return NextResponse.next();

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = await verifySessionToken(token);

  if (!session) {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = '/login';
    loginUrl.search = '';
    loginUrl.searchParams.set('next', pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Role-based page access. Tokens issued before roles existed (no
  // permissions claim) keep full access until the user logs in again;
  // /api/auth/me still returns fresh DB-resolved permissions for the Nav.
  if (session.permissions) {
    const tabKey = tabKeyForPath(pathname);
    const allowed = session.is_super || (tabKey ? session.permissions.includes(tabKey) : true);
    if (!allowed) {
      if (pathname.startsWith('/api/')) {
        return NextResponse.json({ error: 'You do not have access to this section' }, { status: 403 });
      }
      const firstKey = session.permissions.length > 0 ? session.permissions[0] : null;
      const targetUrl = request.nextUrl.clone();
      targetUrl.pathname = firstKey ? `/${firstKey}` : '/login';
      targetUrl.search = '';
      return NextResponse.redirect(targetUrl);
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
