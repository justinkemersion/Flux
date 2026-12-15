import type { ShowcaseApp } from "../data/showcase-apps";
import { cardClass, focusSecondary } from "./landing-ui";

const ctaClass = `inline-flex min-h-[44px] items-center rounded-sm text-sm font-medium text-zinc-300 underline-offset-4 transition-colors hover:text-white hover:underline ${focusSecondary}`;

export function ShowcaseAppCard({ app }: { app: ShowcaseApp }) {
  return (
    <article className={cardClass}>
      <h3 className="text-lg font-semibold tracking-tight text-zinc-100">{app.name}</h3>
      <p className="mt-3 text-sm leading-relaxed text-zinc-300">{app.description}</p>
      <div className="mt-auto pt-4">
        <a href={app.href} target="_blank" rel="noopener noreferrer" className={ctaClass}>
          Open app →
        </a>
      </div>
    </article>
  );
}
