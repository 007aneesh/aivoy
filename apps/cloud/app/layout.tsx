import type { Metadata } from 'next';
import { AuthRoot } from '@/components/auth';
import { Analytics } from '@vercel/analytics/next';
import './globals.css';

export const metadata: Metadata = {
  title: 'aivoy — managed AI concierge',
  description:
    'Drop-in AI chatbot for your app. Pick a model, paste your key, copy a token. Tools as webhooks.',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <AuthRoot>
      <html lang="en">
        <body>
          {children}
          <Analytics />
        </body>
      </html>
    </AuthRoot>
  );
}
