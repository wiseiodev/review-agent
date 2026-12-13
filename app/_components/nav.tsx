"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

// The analytics tabs are pages of the first link.
const ANALYTICS = ["/", "/findings", "/usage", "/performance"];

const LINKS = [
  { href: "/", label: "Analytics" },
  { href: "/reviews", label: "Reviews" },
  { href: "/settings", label: "Settings" },
  { href: "/routing", label: "Routing" },
  { href: "/memory", label: "Lessons" },
  { href: "/changes", label: "Changes" },
];

export function Nav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Admin" className="nav">
      {LINKS.map(({ href, label }) => {
        const current =
          href === "/"
            ? ANALYTICS.includes(pathname)
            : pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={current ? "page" : undefined}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
