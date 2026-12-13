import type { Metadata } from "next";
import { ADMIN_ORG, PRODUCT_NAME } from "../../agent/lib/config";
import { one, type SearchParams } from "../_components/notice";

export const metadata: Metadata = { title: "Sign in" };

const ERRORS: Record<string, string> = {
  "not-member":
    "Only active members of this deployment's GitHub organization can sign in. If you are a member, an organization owner may need to approve the admin's GitHub app.",
  expired: "That sign-in took too long or came from another tab. Try again.",
  github: "GitHub did not finish the sign-in. Try again in a minute.",
  "not-configured":
    "Sign-in is not set up on this deployment yet. It needs the GitHub organization, the GitHub OAuth app, and the session secret in its environment.",
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const error = ERRORS[one((await searchParams).error) ?? ""];
  return (
    <main className="sign-in">
      <h1>{PRODUCT_NAME}</h1>
      <p>
        See what the review agent did and what it cost, and change how it
        reviews. Sign in with GitHub
        {ADMIN_ORG && ` as a member of the ${ADMIN_ORG} organization`}.
      </p>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      <a href="/auth/github" className="button">
        Sign in with GitHub
      </a>
    </main>
  );
}
