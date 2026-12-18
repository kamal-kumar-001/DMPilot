'use client';

import * as React from 'react';
import Navbar from '@/components/landing/Navbar';
import Footer from '@/components/landing/Footer';
import { AmbientBackground } from '@/components/landing/AmbientBackground';
import { ShieldCheck, Lock } from 'lucide-react';

const SECTIONS = [
  {
    id: 1,
    title: 'What this tool is',
    desc: 'MindLedger Uploads is a private tool used by the channel owner to publish videos to his own YouTube channel. It is not offered to the public and it has no other users.',
  },
  {
    id: 2,
    title: 'How it connects to YouTube',
    desc: 'It uploads through the YouTube Data API v3, using the channel owner\u2019s own OAuth authorisation. Nothing is uploaded without that authorisation.',
  },
  {
    id: 3,
    title: 'What it stores',
    desc: 'It stores the OAuth refresh token that keeps that authorisation working, and nothing else about any person.',
  },
  {
    id: 4,
    title: 'What it does not do',
    desc: 'It does not collect, read, sell or share data about viewers or any third party.',
  },
  {
    id: 5,
    title: 'Revoking access',
    desc: 'The authorisation can be revoked at any time from the Google account\u2019s third-party access page at myaccount.google.com/permissions. Once revoked, the tool can no longer upload anything.',
  },
];

export default function MindLedgerUploadsPrivacyPage() {
  return (
    <div className="bg-[#FAF9F5] min-h-screen text-slate-900 antialiased selection:bg-emerald-100 selection:text-emerald-900 relative overflow-x-hidden">
      <AmbientBackground />
      <Navbar />

      <main className="max-w-4xl mx-auto px-6 py-32 space-y-12 relative z-10">
        {/* Page Title */}
        <div className="space-y-4 border-b border-slate-200 pb-8">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 border border-emerald-200 px-3.5 py-1.5 text-xs font-semibold text-emerald-800 shadow-sm">
            <Lock className="h-4 w-4 text-primary" />
            <span>YouTube Data API</span>
          </div>
          <h1 className="text-4xl font-extrabold tracking-tight text-slate-900 sm:text-5xl">
            MindLedger Uploads Privacy Policy
          </h1>
          <p className="text-slate-500 text-sm leading-relaxed max-w-xl">
            Last updated 18 December 2026. This policy explains how the MindLedger Uploads tool
            handles data.
          </p>
        </div>

        {/* Callout */}
        <div className="bg-white border border-emerald-200 rounded-3xl p-6 flex flex-col sm:flex-row items-start gap-4 shadow-sm">
          <ShieldCheck className="h-6 w-6 text-primary flex-shrink-0 mt-0.5" />
          <div className="space-y-1.5">
            <h4 className="font-bold text-slate-900 text-base">In one line</h4>
            <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
              A private uploader for one channel, running on the owner&apos;s own authorisation, that
              keeps a token and nothing else.
            </p>
          </div>
        </div>

        {/* Main Content Sections */}
        <div className="space-y-10 text-sm sm:text-base text-slate-700 leading-relaxed">
          {SECTIONS.map((section) => (
            <section
              key={section.id}
              className="bg-white p-7 rounded-3xl border border-slate-200 shadow-sm space-y-4"
            >
              <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2.5">
                <span className="text-primary">{section.id}.</span>
                <span>{section.title}</span>
              </h2>
              <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">{section.desc}</p>
            </section>
          ))}
        </div>
      </main>

      <Footer />
    </div>
  );
}
