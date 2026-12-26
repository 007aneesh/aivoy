import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';
import { devAuthEnabled } from './lib/auth/mode';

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

export default function middleware(req: NextRequest, event: NextFetchEvent) {
  if (isPublicEmbedRoute(req)) return embed(req);
  if (devAuth) return NextResponse.next();
  return withClerk(req, event);
}

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
