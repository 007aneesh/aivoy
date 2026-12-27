import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';
import { devAuthEnabled, hasSessionCookie, ownAuthEnabled } from './lib/auth/mode';

const isProtectedRoute = createRouteMatcher(['/dashboard(.*)', '/invite(.*)']);

// The public embed API authenticates with a publishable key or a session
// token, so it never reaches Clerk, which throws on tokens it cannot decode.
// OPTIONS is answered here so cross-origin preflights cost nothing.
const isPublicEmbedRoute = createRouteMatcher(['/embed/(.*)']);

function corsHeaders(origin: string | null): Record<string, string> {
  // Per-key origin allow-listing happens in the route handler; the middleware
  // only lets the preflight succeed.
  return {
    'Access-Control-Allow-Origin': origin ?? '*',
    // GET and Last-Event-ID: v2 resumes a run's event stream (/embed/v2/runs/:id/events).
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Last-Event-ID, X-Aivoy-Request-Id',
    'Access-Control-Max-Age': '86400',
  };
}

function embed(req: NextRequest): NextResponse {
  if (req.method === 'OPTIONS') return new NextResponse(null, { status: 204, headers: corsHeaders(req.headers.get('origin')) });
  return NextResponse.next();
}

const withClerk = clerkMiddleware(async (auth, req) => {
  if (isProtectedRoute(req)) await auth.protect();
});

/** `AIVOY_AUTH_PROVIDER=dev` skips Clerk so the console runs without a Clerk account. See lib/auth/mode.ts. */
const devAuth = devAuthEnabled();

/** Same value as INVITE_COOKIE in `@aivoy/auth`, which would pull a database driver into the edge bundle. */
const INVITE_COOKIE = 'aivoy_invite';

/** Sends visitors without a session to sign in. Pages and actions check the session itself (`requireSession`). */
function withOwnAuth(req: NextRequest): NextResponse {
  if (!isProtectedRoute(req) || hasSessionCookie(req.cookies)) return NextResponse.next();
  const { pathname, search } = req.nextUrl;
  const signIn = new URL('/sign-in', req.url);
  signIn.searchParams.set('next', pathname + search);
  const res = NextResponse.redirect(signIn);
  // With sign-up by invitation, the link is what lets a new person in.
  const invite = /^\/invite\/(inv_[\w-]+)$/.exec(pathname)?.[1];
  if (invite) res.cookies.set(INVITE_COOKIE, invite, { httpOnly: true, sameSite: 'lax', secure: req.nextUrl.protocol === 'https:', path: '/api/auth', maxAge: 60 * 60 });
  return res;
}

export default function middleware(req: NextRequest, event: NextFetchEvent) {
  if (isPublicEmbedRoute(req)) return embed(req);
  if (devAuth) return NextResponse.next();
  if (ownAuthEnabled()) return withOwnAuth(req);
  return withClerk(req, event);
}

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
