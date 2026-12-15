import type { Metadata } from "next";
import Link from "next/link";
import { PlatformComparison } from "../components/platform-comparison";

export const metadata: Metadata = {
  title: "Why Flux — A familiar shape, owned directly",
  description:
    "How Flux compares to a general-purpose Postgres platform: smaller, owner-operated, and built for a house of specific apps.",
};

export default function WhyFluxPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-6 py-16 sm:px-8 sm:py-24">
      <PlatformComparison />
      <p className="mt-16">
        <Link
          href="/"
          className="text-sm font-medium text-zinc-400 underline-offset-4 transition-colors hover:text-zinc-200 hover:underline"
        >
          ← Back to the app showcase
        </Link>
      </p>
    </main>
  );
}
