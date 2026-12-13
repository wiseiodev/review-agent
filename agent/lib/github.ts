import { AsyncLocalStorage } from "node:async_hooks";
import {
  ConnectError,
  ConnectorInstallationRequiredError,
  getToken,
} from "@vercel/connect";
import { connectGitHubCredentials } from "@vercel/connect/eve";
import type {
  GitHubApiOptions,
  GitHubChannelCredentials,
} from "eve/channels/github";
import type { SessionAuthContext } from "eve/context";
import { APP_SLUG, GITHUB_CONNECTOR } from "./config";
import { errorFields, logLine } from "./log";
import type { Reply } from "./review";

// The GitHub App's slug. Only a comment that names it starts a turn.
export const BOT_NAME = APP_SLUG;

// The login of the comments that the app posts.
export const BOT_LOGIN = `${BOT_NAME}[bot]`;

/**
 * A token of the GitHub App's installation on the owner, from Vercel Connect.
 * Connect selects the installation by the owner, and with a repository name the
 * token reaches only that repository. A token request that names no owner gets
 * the connector's default installation, so every request names one. Without an
 * installation on the owner, Connect throws ConnectorInstallationRequiredError.
 * A request that names no permission gets each permission of the installation.
 */
function appToken(
  owner: string,
  name?: string,
  permissions?: string[],
): Promise<string> {
  return getToken(GITHUB_CONNECTOR, {
    subject: { type: "app" },
    authorizationDetails: [
      {
        type: "github_app_installation",
        org: owner,
        ...(name ? { repositories: [name] } : {}),
        ...(permissions ? { permissions } : {}),
      },
    ],
  });
}

// A token for one repository, `owner/name`. Any other shape, such as `acme/`
// from a malformed owner, is refused, because a request without a repository
// name gets a token for the owner's whole installation.
async function repositoryToken(
  repo: string,
  permissions?: string[],
): Promise<string> {
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`${repo} is not a repository: owner/name.`);
  }
  return appToken(parts[0], parts[1], permissions);
}

/**
 * The token of one repository, `owner/name`, for a call that the server makes.
 * It can write, so it never goes in a sandbox's firewall: see sandboxToken.
 */
export function installationToken(repo: string): Promise<string> {
  return repositoryToken(repo);
}

/**
 * The token of one repository, `owner/name`, for a sandbox's firewall. It can
 * only read the repository's contents, because PR code can send requests while
 * the firewall adds it, such as from a Git hook.
 */
export function sandboxToken(repo: string): Promise<string> {
  return repositoryToken(repo, ["contents:read"]);
}

// The repository of the channel's current delivery or event.
const channelTarget = new AsyncLocalStorage<string>();

/**
 * Runs `fn` with `repo` as the target of the GitHub channel's own calls, such
 * as Eve's checkout, reactions, PR context, and thread replies.
 */
export function withGitHubTarget<T>(repo: string, fn: () => T): T {
  return channelTarget.run(repo, fn);
}

// The repository that withGitHubTarget set (agent/channels/github.ts), because
// Eve asks for a token without a repository. A call without a target throws,
// so no call uses another installation's token.
function targetRepo(): string {
  const repo = channelTarget.getStore();
  if (!repo) {
    throw new Error("The GitHub channel's call names no repository.");
  }
  return repo;
}

/**
 * The GitHub channel's credentials. Eve uses one installation token for its
 * checkout, which puts it in the sandbox's firewall, and for its API calls. So
 * it is the sandbox's token, and githubApi sends each API call with the
 * server's token. An API call must not fail with the sandbox's token, so a
 * failed request gives a value that GitHub refuses, and only the checkout
 * fails.
 */
export const githubCredentials: GitHubChannelCredentials = {
  ...connectGitHubCredentials(GITHUB_CONNECTOR),
  installationToken: () => {
    const repo = targetRepo();
    return sandboxToken(repo).catch((error: unknown) => {
      logLine("warn", "github.sandbox_token_failed", {
        repository: repo,
        ...errorFields(error),
      });
      return "unavailable";
    });
  },
};

/** Sends each GitHub API call of Eve's channel with the server's token. */
export const githubApi: GitHubApiOptions = {
  fetch: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set(
      "authorization",
      `Bearer ${await installationToken(targetRepo())}`,
    );
    return fetch(url, { ...init, headers });
  },
};

// Matches the invocation token as Eve does: any case, and no handle character
// after it, so a longer name does not match. The `u` flag case-folds as Eve
// does, so `ſ` (long s) after the token counts as a handle character.
const MENTION = new RegExp(`@${BOT_NAME}(?![A-Za-z0-9_-])`, "iu");

export function namesAgent(commentBody: string): boolean {
  return MENTION.test(commentBody);
}

/**
 * The PR that a GitHub session's continuation token names, and the first
 * comment of the review thread for a session of thread replies. Eve prefixes
 * the channel's token with the channel name:
 * - `github:repo:<id>:pull:<n>`: the PR's review session.
 * - `github:repo:<id>:pull:<n>:review-comment:<root>`: a review thread's session.
 * Null for any other session, such as an eval's.
 */
export function prConversation(token: string | undefined) {
  const match = /^github:repo:(\d+):pull:(\d+)(?::review-comment:(\d+))?$/.exec(
    token ?? "",
  );
  if (!match) return null;
  return {
    repositoryId: Number(match[1]),
    pr: Number(match[2]),
    rootCommentId: match[3] ? Number(match[3]) : null,
  };
}

// The repository that the delivery's verified webhook names. The channel's
// auth (defaultGitHubAuth) records its name with its ID, so the name needs no
// GitHub read without a repository's token.
export function repoName(
  auth: SessionAuthContext | null | undefined,
  repositoryId: number,
): string {
  const { repository, repository_id } = auth?.attributes ?? {};
  if (typeof repository !== "string" || repository_id !== `${repositoryId}`) {
    throw new Error("The session's auth names no repository.");
  }
  return repository;
}

export class GitHubReadError extends Error {
  constructor(
    path: string,
    readonly status: number,
  ) {
    super(`GitHub GET ${path} returned ${status}.`);
  }
}

/**
 * The PR's timeline comments by people, oldest first. Apps, including this
 * agent and other review bots, are left out.
 */
export async function prReplies(repo: string, pr: number): Promise<Reply[]> {
  const comments = await githubPages<{
    user: { login: string; type: string } | null;
    created_at: string;
    body: string | null;
  }>(`/repos/${repo}/issues/${pr}/comments`);
  return comments.flatMap((c) =>
    c.user?.type === "User"
      ? [{ author: c.user.login, at: c.created_at, body: c.body ?? "" }]
      : [],
  );
}

/**
 * The PR's title, head branch, and full body, or null when GitHub cannot be
 * read. The channel's `<github_pull_request>` block cuts the body at 4,000
 * characters, and a review without a Linear issue takes its intent from the
 * body.
 */
export async function prText(repo: string, pr: number) {
  try {
    const pull = await githubJson<{
      title: string;
      body: string | null;
      head: { ref: string };
    }>(`/repos/${repo}/pulls/${pr}`);
    return {
      title: pull.title,
      branch: pull.head.ref,
      body: pull.body ?? "",
    };
  } catch (error) {
    console.warn("Could not read the PR body", { error });
    return null;
  }
}

/**
 * The repository's name as GitHub gives it when the GitHub App's installation
 * on the repository's owner can reach the repository, or null. The installation
 * token also reads public repositories outside the installation, so this lists
 * the installation's repositories instead of reading the repository.
 */
export async function installedRepo(repo: string): Promise<string | null> {
  const name = repo.toLowerCase();
  let token: string;
  try {
    token = await appToken(repo.split("/")[0]);
  } catch (error) {
    if (error instanceof ConnectorInstallationRequiredError) return null;
    throw error;
  }
  for (let page = 1; ; page++) {
    const response = await get(
      `/installation/repositories?per_page=100&page=${page}`,
      token,
    );
    const { repositories } = (await response.json()) as {
      repositories: { full_name: string }[];
    };
    const match = repositories.find((r) => r.full_name.toLowerCase() === name);
    if (match) return match.full_name;
    if (repositories.length < 100) return null;
  }
}

/**
 * Whether GitHub refused a token because the installation does not list the
 * repository. Vercel Connect's own message is generic, so this reads
 * GitHub's message, which Connect passes in `vendor`. GitHub refuses a renamed
 * or deleted repository with the same message.
 */
export const notInstalled = (error: unknown) =>
  error instanceof ConnectError &&
  String(error.vendor?.message).includes(
    "not accessible to the parent installation",
  );

// A person's base role on a repository, as GitHub gives it. Maintain counts as
// write, and triage as read.
export type RepoPermission = "admin" | "write" | "read" | "none";

/**
 * The person's role on the repository. GitHub computes it from the
 * repository, its teams, and its organization, and gives none to a person
 * outside the repository. Any error throws, a 404 included, because a 404
 * can mean that the token cannot reach the repository, not that the person
 * has no role.
 */
export async function repoPermission(
  repo: string,
  login: string,
): Promise<RepoPermission> {
  const { permission } = await githubJson<{ permission: RepoPermission }>(
    `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
  );
  return permission;
}

/** Whether a role can change a repository's review records and settings. */
export const canWrite = (permission: RepoPermission) =>
  permission === "admin" || permission === "write";

/**
 * An open PR as GitHub's REST API lists it, with the fields of a webhook's
 * `pull_request` object.
 */
export interface OpenPull {
  number: number;
  head: { sha: string };
  base: { repo: Record<string, unknown> };
}

/** Each open PR of the repository. */
export const openPulls = (repo: string) =>
  githubPages<OpenPull>(`/repos/${repo}/pulls?state=open`);

/** The number and head SHA of each open PR of the repository. */
export async function openHeads(
  repo: string,
): Promise<{ pr: number; headSha: string }[]> {
  const pulls = await openPulls(repo);
  return pulls.map((p) => ({ pr: p.number, headSha: p.head.sha }));
}

// The repository that a REST path names, such as `/repos/o/r/pulls`. Each
// REST call uses that repository's token, so a call cannot reach another
// repository with it.
function pathRepo(path: string): string {
  const match = /^\/repos\/([^/]+\/[^/?#]+)/.exec(path);
  if (!match) throw new Error(`GitHub path ${path} names no repository.`);
  return match[1];
}

async function get(
  path: string,
  token: string,
  accept = "application/vnd.github+json",
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetch(`https://api.github.com${path}`, {
    signal,
    headers: {
      accept,
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) throw new GitHubReadError(path, response.status);
  return response;
}

/**
 * Reads the GitHub REST API server side, with the token of the repository
 * that the path names. The token never enters the sandbox.
 */
export async function githubRead(
  path: string,
  accept?: string,
  signal?: AbortSignal,
): Promise<Response> {
  return get(path, await installationToken(pathRepo(path)), accept, signal);
}

/** Reads a GitHub REST path, as githubRead does, and returns its JSON body. */
export async function githubJson<T>(
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  return (await (await githubRead(path, undefined, signal)).json()) as T;
}

/**
 * Each item of a GitHub REST list, read 100 to a page until a page is short,
 * or until `maxPages` pages.
 */
export async function githubPages<T>(
  path: string,
  maxPages = Number.POSITIVE_INFINITY,
): Promise<T[]> {
  const items: T[] = [];
  const query = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    const batch = await githubJson<T[]>(
      `${path}${query}per_page=100&page=${page}`,
    );
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

export class GitHubWriteError extends Error {
  constructor(
    method: string,
    path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`GitHub ${method} ${path} returned ${status}: ${body.slice(0, 300)}`);
  }
}

/**
 * Writes to the GitHub REST API server side, such as a check run or a PR
 * review, with the token of the repository that the path names. The token
 * never enters the sandbox.
 */
export async function githubWrite<T>(
  method: "POST" | "PATCH",
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${await installationToken(pathRepo(path))}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new GitHubWriteError(
      method,
      path,
      response.status,
      await response.text(),
    );
  }
  return (await response.json()) as T;
}

/**
 * Runs a GitHub GraphQL query or mutation server side, such as a blame, with
 * the token of the repository `repo` that it reads or changes.
 */
export async function githubGraphql<T>(
  repo: string,
  query: string,
  variables: Record<string, unknown>,
  // With `partial`, a field that GitHub could not read is null in the result.
  { signal, partial = false }: { signal?: AbortSignal; partial?: boolean } = {},
): Promise<T> {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    signal,
    headers: {
      authorization: `Bearer ${await installationToken(repo)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new GitHubReadError("/graphql", response.status);
  const { data, errors } = (await response.json()) as {
    data?: T;
    errors?: { message: string }[];
  };
  if (!data || (errors?.length && !partial)) {
    throw new Error(`GitHub GraphQL failed: ${errors?.[0]?.message}`);
  }
  return data;
}
