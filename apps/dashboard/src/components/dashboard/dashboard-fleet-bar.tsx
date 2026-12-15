"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut } from "next-auth/react";

const focus =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950";

function settingsTrailSegment(pathname: string): { href?: string; label: string }[] {
  if (pathname === "/settings") {
    return [{ label: "Settings" }];
  }
  if (pathname === "/settings/keys") {
    return [
      { href: "/settings", label: "Settings" },
      { label: "API Keys" },
    ];
  }
  if (pathname === "/settings/mcp-tokens") {
    return [
      { href: "/settings", label: "Settings" },
      { label: "MCP Tokens" },
    ];
  }
  return [{ label: "Settings" }];
}

function breadcrumbTrail(
  pathname: string,
  userSegment: string,
): { href?: string; label: string; title?: string }[] {
  const trail: { href?: string; label: string; title?: string }[] = [
    { href: "/", label: "Flux" },
    { href: "/projects", label: "Projects" },
    { label: userSegment, title: userSegment },
  ];

  if (pathname.startsWith("/settings")) {
    trail.push(...settingsTrailSegment(pathname));
    return trail;
  }

  if (pathname === "/agent-activity") {
    trail.push({ label: "Agent Activity" });
    return trail;
  }

  const projectSlugMatch = /^\/projects\/([^/]+)$/.exec(pathname);
  if (projectSlugMatch) {
    trail.push({ label: projectSlugMatch[1] ?? "Project" });
  }

  return trail;
}

export function DashboardFleetBar({ userSegment }: { userSegment: string }) {
  const pathname = usePathname() ?? "/projects";
  const trail = breadcrumbTrail(pathname, userSegment);

  return (
    <header className="sticky top-0 z-50 border-b border-zinc-800/80 bg-zinc-950/70 backdrop-blur-md">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-8 lg:px-10">
        <nav
          className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-zinc-400"
          aria-label="Breadcrumb"
        >
          {trail.map((segment, idx) => (
            <span key={`${segment.label}-${idx}`} className="flex min-w-0 items-center gap-2">
              {idx > 0 ? (
                <span className="text-zinc-600" aria-hidden>
                  /
                </span>
              ) : null}
              {segment.href ? (
                <Link
                  href={segment.href}
                  className={`shrink-0 transition-colors hover:text-zinc-100 ${idx === 0 ? `font-medium text-zinc-100 hover:text-white ${focus}` : `text-zinc-300 ${focus}`}`}
                >
                  {segment.label}
                </Link>
              ) : (
                <span
                  className={`min-w-0 truncate ${
                    idx === trail.length - 1
                      ? "text-zinc-200"
                      : segment.title
                        ? "text-zinc-500"
                        : "text-zinc-200"
                  }`}
                  title={segment.title}
                >
                  {segment.label}
                </span>
              )}
            </span>
          ))}
        </nav>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:justify-end">
          <Link
            href="/docs"
            className={`rounded-md px-2 py-1 text-xs text-zinc-500 transition-colors hover:text-zinc-300 ${focus}`}
          >
            Docs
          </Link>
          <Link
            href="/agent-activity"
            className={`rounded-md px-2 py-1 text-xs text-zinc-500 transition-colors hover:text-zinc-300 ${focus}`}
          >
            Agent Activity
          </Link>
          <Link
            href="/settings"
            className={`rounded-md px-2 py-1 text-xs text-zinc-500 transition-colors hover:text-zinc-300 ${focus}`}
          >
            Settings
          </Link>
          <button
            type="button"
            onClick={() => {
              void signOut({ callbackUrl: "/projects" });
            }}
            className={`rounded-md px-2 py-1 text-xs text-zinc-500 transition-colors hover:text-zinc-300 ${focus}`}
          >
            Sign out
          </button>
          <Link
            href="/projects?create=1"
            className={`rounded-md border border-zinc-700 bg-zinc-900/70 px-3 py-1.5 text-sm font-medium text-zinc-100 transition-colors hover:border-zinc-500 hover:bg-zinc-800 ${focus}`}
          >
            + New Project
          </Link>
        </div>
      </div>
    </header>
  );
}
