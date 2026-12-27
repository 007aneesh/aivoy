import type { Metadata } from 'next';
import { Analytics } from '@vercel/analytics/next';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'aivoy: an AI assistant for your website', template: '%s · aivoy' },
  description: 'Add an AI assistant to your website with one line of code. It answers from your content and your live data, with the AI model you choose. Open source.',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
