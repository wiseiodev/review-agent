import Link from "next/link";
import type { ReactNode } from "react";
import { PRODUCT_NAME } from "../../agent/lib/config";
import { BOT_NAME } from "../../agent/lib/github";
import { Nav } from "../_components/nav";
import { repoAccess } from "../_lib/access";

export default async function AdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { login, unchecked, uninstalled } = await repoAccess();
  return (
    <>
      <header className="topbar">
        <Link href="/" className="brand">
          {PRODUCT_NAME}
        </Link>
        <Nav />
        <form action="/auth/sign-out" method="post" className="account">
          <span className="muted">{login}</span>
          <button type="submit" className="button quiet">
            Sign out
          </button>
        </form>
      </header>
      <main className="page">
        {/* No name: the person may not be able to read the repository. */}
        {uninstalled.length > 0 && (
          <p role="alert" className="notice error">
            The GitHub App's installation is missing an enrolled repository, or
            that repository was renamed or deleted. These pages leave it out. If
            the repository still has its enrolled name, add it to the{" "}
            <a href={`https://github.com/apps/${BOT_NAME}/installations/new`}>
              GitHub App's installation
            </a>
            . A renamed or deleted repository needs a change to its enrollment
            record, which the installation cannot make. A reload cannot fix
            this.
          </p>
        )}
        {unchecked.length > 0 && (
          <p role="alert" className="notice error">
            GitHub did not answer for each repository, so these pages can leave
            out a repository that you can reach. Reload the page to try again.
          </p>
        )}
        {children}
      </main>
    </>
  );
}
