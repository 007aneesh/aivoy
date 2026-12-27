import type { Metadata } from 'next';
import { Archivo, JetBrains_Mono } from 'next/font/google';
import { Analytics } from '@vercel/analytics/next';
import './globals.css';

// Downloaded when the app is built and served from here, so visitors' browsers never call Google.
const sans = Archivo({ subsets: ['latin'], axes: ['wdth'], variable: '--font-archivo' });
const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-code' });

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
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
