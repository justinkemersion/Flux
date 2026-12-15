import Link from "next/link";
import { FLUX_MCP_CONNECT_HREF, FLUX_MCP_GUIDE_HREF } from "../data/landing-links";
import {
  cardClass,
  primaryCtaClass,
  secondaryCtaClass,
  sectionLabelClass,
  sectionTitleClass,
} from "./landing-ui";

const interfaces = [
  {
    title: "Dashboard",
    audience: "For humans",
    body: "Browse projects, inspect schemas, manage backups, run project doctor, and sync FLUX.md briefs in the browser.",
  },
  {
    title: "CLI",
    audience: "For operators",
    body: "Provision stacks, push migrations, and automate backup-aware workflows from the terminal — the same control plane MCP calls.",
  },
  {
    title: "MCP",
    audience: "For AI coding agents",
    body: "Cursor, Codex, Claude, and other MCP clients get structured, capability-scoped project context — inspect and plan by default.",
  },
] as const;

export function AgentAccessSection() {
  return (
    <section
      id="agents"
      aria-labelledby="agents-heading"
      className="scroll-mt-24 text-left"
    >
      <p className={sectionLabelClass}>Agent access</p>
      <h2 id="agents-heading" className={sectionTitleClass}>
        Built for apps. Ready for agents.
      </h2>
      <p className="mt-4 max-w-2xl text-sm leading-relaxed text-zinc-400">
        The same projects, from the dashboard, the terminal, or an AI coding tool.
      </p>

      <ul className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-5">
        {interfaces.map((item) => (
          <li key={item.title}>
            <article className={cardClass}>
              <p className="font-mono text-[10px] uppercase tracking-[0.15em] text-zinc-500">
                {item.audience}
              </p>
              <h3 className="mt-2 text-base font-semibold tracking-tight text-zinc-100">
                {item.title}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">{item.body}</p>
            </article>
          </li>
        ))}
      </ul>

      <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:gap-4">
        <Link href={FLUX_MCP_CONNECT_HREF} className={primaryCtaClass}>
          Connect your AI tool
        </Link>
        <Link href={FLUX_MCP_GUIDE_HREF} className={secondaryCtaClass}>
          Read MCP guide
        </Link>
      </div>
    </section>
  );
}
