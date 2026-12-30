import { NextResponse, type NextRequest } from 'next/server';

import { isEmailAllowlisted } from '@/lib/auth-allowlist';
import { hasContentAppAccess } from '@/lib/auth-app-access';
import { createSupabaseMiddlewareClient } from '@/lib/supabase-ssr';

function loginRedirect(req: NextRequest, path: string, error?: string): NextResponse {
  const u = new URL('/login', req.url);
  u.searchParams.set('next', path);
  if (error) u.searchParams.set('error', error);
  return NextResponse.redirect(u);
}

export async function middleware(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const res = NextResponse.next({ request: req });
  let next = path;
  if (path.startsWith('/content/weekly-reels/') && req.nextUrl.searchParams.get('music') === 'compare') {
    next += req.nextUrl.search;
  } else if (path === '/content/review/settings' && req.nextUrl.searchParams.get('ingest') === 'manual') {
    next += '?ingest=manual';
  }

  const supabase = createSupabaseMiddlewareClient(req, res);
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user?.email || !isEmailAllowlisted(user.email)) {
    if (path.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return loginRedirect(req, next);
  }

  if (!hasContentAppAccess(user)) {
    if (path.startsWith('/api/')) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    await supabase.auth.signOut();
    const redirect = loginRedirect(req, next, 'no_app_access');
    // Carry the sign-out cookie changes (written to `res`) onto the redirect.
    for (const cookie of res.cookies.getAll()) {
      redirect.cookies.set(cookie);
    }
    return redirect;
  }

  return res;
}

export const config = {
  matcher: [
    '/content/stories/:path*',
    '/content/weekly-reels/:path*',
    '/content/music/:path*',
    '/content/review',
    '/content/review/:path*',
    '/content/assets',
    '/content/assets/:path*',
    '/content/publishing',
    '/content/publishing/:path*',
    '/api/content-review/:path*',
    '/api/content-assets/:path*',
  ],
};
