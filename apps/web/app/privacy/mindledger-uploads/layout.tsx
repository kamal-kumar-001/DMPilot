import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'MindLedger Uploads Privacy Policy',
  description: 'How the MindLedger Uploads tool handles data.',
  alternates: { canonical: '/privacy/mindledger-uploads' },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
