import { SHOWCASE_APPS } from "../data/showcase-apps";
import { FadeIn } from "./fade-in";
import { ShowcaseAppCard } from "./showcase-app-card";

export function AppShowcase() {
  return (
    <section id="apps" aria-labelledby="apps-heading" className="scroll-mt-24 text-left">
      <FadeIn>
        <h2
          id="apps-heading"
          className="text-2xl font-medium tracking-tight text-white sm:text-3xl"
        >
          Live products on one foundation.
        </h2>
      </FadeIn>

      <FadeIn delay={0.08} className="mt-8">
        <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-5">
          {SHOWCASE_APPS.map((app) => (
            <li key={app.id}>
              <ShowcaseAppCard app={app} />
            </li>
          ))}
        </ul>
      </FadeIn>
    </section>
  );
}
