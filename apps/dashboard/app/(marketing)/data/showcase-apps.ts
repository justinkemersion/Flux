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
    id: "yeastcoast",
    name: "YeastCoast",
    description: "Public recipes and brew logs for homebrewers.",
    href: "https://yeastcoast.vsl-base.com/",
  },
  {
    id: "logos-engine",
    name: "Logos Engine",
    description: "Read Homer and Plato from the Greek, with English beside it.",
    href: "https://logos.vsl-base.com/",
  },
  {
    id: "the-shelf",
    name: "The Shelf",
    description: "Essays you can read, with the notes that started them.",
    href: "https://theshelf.vsl-base.com/",
  },
  {
    id: "living-language",
    name: "Living Language",
    description: "Spanish for whatever you are doing right now.",
    href: "https://livinglanguage.vsl-base.com/",
  },
  {
    id: "vessel-ledger",
    name: "Vessel Ledger",
    description: "A household ledger for bills and recurring payments.",
    status: "Demo Ready",
    href: "https://ledger.vsl-base.com/",
  },
  {
    id: "bloom-atelier",
    name: "Bloom Atelier",
    description: "Browse handmade pieces from small studios.",
    status: "Demo Ready",
    href: "https://bloom.vsl-base.com/",
  },
];
