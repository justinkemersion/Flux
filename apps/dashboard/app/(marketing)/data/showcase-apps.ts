/**
 * Apps shown on the public landing page.
 *
 * `status: "Demo Ready"` is not rendered. `/demo` still derives
 * `SHOWCASE_DEMO_APPS` from it in `landing-links.ts`.
 */
export type ShowcaseStatus = "Demo Ready";

export type ShowcaseApp = {
  /** Stable kebab-case slug used as the React key. */
  id: string;
  name: string;
  description: string;
  status?: ShowcaseStatus;
  href: string;
};

export const SHOWCASE_APPS: ShowcaseApp[] = [
  {
    id: "vessel-ledger",
    name: "Vessel Ledger",
    description: "A calm ledger for obligations and recurring records.",
    status: "Demo Ready",
    href: "https://ledger.vsl-base.com/",
  },
  {
    id: "habitat",
    name: "Habitat",
    description: "Persistent atmosphere context for conscious home-building.",
    status: "Demo Ready",
    href: "https://habitat.vsl-base.com/",
  },
  {
    id: "mailpilot-ai",
    name: "MailPilot AI",
    description: "Inbox maintenance for real life.",
    href: "https://mailpilot.vsl-base.com/",
  },
  {
    id: "bloom-atelier",
    name: "Bloom Atelier",
    description: "An editorial marketplace for independent makers.",
    href: "https://bloom.vsl-base.com/",
  },
  {
    id: "yeastcoast",
    name: "YeastCoast",
    description: "A brewing project for repeatable, classic-quality beer.",
    href: "https://yeastcoast.vsl-base.com",
  },
  {
    id: "logos-engine",
    name: "Logos Engine",
    description: "Read the Greek world from the source.",
    href: "https://logos.vsl-base.com/",
  },
];
