import { devAuthEnabled } from '@/lib/auth/mode';

export const dynamic = 'force-dynamic';

async function serve(req: Request): Promise<Response> {
  if (devAuthEnabled()) return Response.json({ message: 'Not found.' }, { status: 404 });
  const { serveAuth } = await import('@/lib/auth/own');
  return serveAuth(req);
}

export { serve as GET, serve as POST };
