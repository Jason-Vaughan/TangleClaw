import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Fleet Pack Marketplace (Coming Soon) | TangleClaw",
  description:
    "Coming soon: a home for TangleClaw Fleet Packs — ready-to-run multi-agent fleet configurations, custom roles, starter rules, and workflows. Not yet available.",
  alternates: {
    canonical: "https://tangleclaw.com/marketplace",
  },
  openGraph: {
    title: "Fleet Pack Marketplace (Coming Soon) | TangleClaw",
    description:
      "Coming soon: a home for TangleClaw Fleet Packs — ready-to-run multi-agent fleet configurations, custom roles, starter rules, and workflows.",
    url: "https://tangleclaw.com/marketplace",
    siteName: "TangleClaw",
    locale: "en_US",
    type: "website",
  },
  twitter: {
    card: "summary",
    title: "Fleet Pack Marketplace (Coming Soon) | TangleClaw",
    description:
      "Coming soon: a home for TangleClaw Fleet Packs — ready-to-run multi-agent fleet configurations, custom roles, starter rules, and workflows.",
  },
};

const FOCUS_RING =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/70";

export default function MarketplacePage() {
  return (
    <div className="min-h-screen bg-black text-white flex flex-col items-center selection:bg-white selection:text-black font-sans">
      <main className="flex-1 w-full max-w-3xl px-6 py-24 md:py-32 flex flex-col items-center text-center">
        <span className="inline-flex items-center justify-center px-5 py-2 mb-8 text-sm font-semibold uppercase tracking-widest text-zinc-300 bg-zinc-900 border border-white/10 rounded-full">
          Coming Soon
        </span>

        <h1 className="text-3xl md:text-4xl lg:text-5xl font-semibold tracking-tight leading-tight text-transparent bg-clip-text bg-gradient-to-br from-white via-gray-200 to-zinc-500 pb-2">
          Fleet Pack Marketplace
        </h1>

        <div className="space-y-6 mt-8 max-w-2xl">
          <p className="text-lg md:text-xl text-zinc-100 font-medium leading-relaxed">
            A home for ready-to-run TangleClaw Fleet Packs — versioned, portable multi-agent
            configurations with custom roles, starter rules, and workflows for the TangleClaw
            ecosystem.
          </p>
          <p className="text-base md:text-lg text-zinc-400 leading-relaxed">
            We&apos;re building a marketplace where you&apos;ll be able to buy and sell commercial
            Fleet Packs, and share or trade free and community Fleet Packs, with other operators.
            It isn&apos;t available yet — no listings, transactions, or downloads happen here
            today.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-4 pt-12">
          <Link
            href="/"
            className={`inline-flex items-center justify-center px-8 py-4 text-base font-semibold text-black bg-white rounded-full hover:bg-gray-200 transition-colors shadow-lg hover:shadow-xl hover:scale-105 duration-200 ${FOCUS_RING}`}
          >
            Back to Home
          </Link>
          <a
            href="https://github.com/Jason-Vaughan/TangleClaw"
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex items-center justify-center px-8 py-4 text-base font-semibold text-white bg-zinc-900 border border-white/10 rounded-full hover:bg-zinc-800 transition-colors duration-200 ${FOCUS_RING}`}
          >
            View on GitHub
          </a>
        </div>
      </main>

      <footer className="w-full py-10 border-t border-white/10 text-center flex flex-col items-center space-y-4">
        <p className="text-sm text-zinc-400">
          &copy; {new Date().getFullYear()} TangleClaw.
        </p>
        <a
          href="https://github.com/Jason-Vaughan/TangleClaw/blob/main/LICENSE"
          target="_blank"
          rel="noopener noreferrer"
          className={`text-sm text-zinc-400 hover:text-white transition-colors underline decoration-white/20 underline-offset-4 ${FOCUS_RING}`}
        >
          View License on GitHub
        </a>
      </footer>
    </div>
  );
}
