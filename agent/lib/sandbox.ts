import { Sandbox, type Session } from "@vercel/sandbox";
import { defineState, type SessionContext } from "eve/context";
import type { HookContext } from "eve/hooks";
import { environment } from "../sandbox";
import { cliReviewId } from "./cli-reviews";
import { githubJson, prConversation, repoName } from "./github";
import { logLine } from "./log";
import { type Profile, reviewProfile } from "./settings";

// The last turn whose checkout_pr opened the session's sandbox.
const openedIn = defineState("review-agent.sandbox-turn", () => "");

// How much longer a VM lives once an install starts in it. The longer timeout
// is the mark that an install ran in that VM. PR code has no Vercel credential
// to change it, and a new VM starts without it. A sandbox tag cannot be the
// mark: Eve writes its own tags again when it repeats a crashed step. Eve also
// extends a VM's timeout during long work, so a VM without an install can carry
// the mark. That costs one restart. Eve never shortens a timeout, so a VM with
// an install never loses the mark.
const INSTALL_MARK_MS = 60_000;

/**
 * Marks the sandbox's VM before an install starts in it, and returns that VM.
 * The install must start through it: a command of the sandbox starts a new VM,
 * without the mark, when the marked one stopped.
 */
export async function markInstall(sandbox: { name: string }) {
  const vm = (await Sandbox.get({ name: sandbox.name })).currentSession();
  await vm.extendTimeout(INSTALL_MARK_MS);
  return vm;
}

/**
 * Stops the sandbox's VM when `leftover` finds that PR code can still run in
 * it. The stop ends every process of the VM, also one that left its process
 * group or runs as root, and the next command starts a new VM with the same
 * files. It throws when it fails, so a caller never allows a GitHub token
 * beside such a process.
 */
async function endVm(
  ctx: SessionContext,
  leftover: (vm: Session, sandbox: Sandbox) => boolean,
) {
  const sandbox = await ctx.getSandbox(environment);
  const vercel = await Sandbox.get({ name: sandbox.name });
  if (leftover(vercel.currentSession(), vercel)) await sandbox.stop();
}

/** Stops a VM that started before this call, so before the turn that makes it. */
export function endEarlierVm(ctx: SessionContext) {
  const now = Date.now();
  return endVm(ctx, (vm) => !vm.startedAt || vm.startedAt.getTime() < now);
}

// A failed Vercel call for a log line: its error name, never its message.
const failure = (error: unknown) => ({
  error: error instanceof Error ? error.name : "unknown",
});

/**
 * Opens the session's sandbox for a review of a repository at the vCPUs of that
 * repository's profile, and returns the profile, or null when the settings
 * cannot be read. A resume keeps a sandbox's vCPUs, and Vercel applies a new
 * count when the sandbox next starts. So a sandbox at another count gets the
 * new count, stops, and starts again, with its files. A failed resize is
 * logged, and the review runs at the old count. A VM where an install ran stops
 * first, and a failure of that stop fails the checkout.
 */
export async function openReviewSandbox(
  ctx: SessionContext,
  repository: string,
  pinnedProfile?: Profile,
) {
  openedIn.update(() => ctx.session.turn.id);
  await endVm(ctx, (vm, vercel) => vm.timeout !== vercel.timeout);
  const sandbox = await ctx.getSandbox(environment);
  const line = { sessionId: ctx.session.id, sandbox: sandbox.name };
  let profile: Profile | null = null;
  try {
    profile = pinnedProfile ?? (await reviewProfile(repository));
    const vcpus = profile.sandboxVcpus;
    const vercel = await Sandbox.get({ name: sandbox.name });
    const from = vercel.vcpus ?? null;
    if (from === vcpus) return { sandbox, profile };
    await vercel.update({ resources: { vcpus } });
    await sandbox.stop();
    logLine("info", "sandbox.resized", { ...line, from, vcpus });
  } catch (error) {
    logLine("warn", "sandbox.resize_failed", {
      ...line,
      vcpus: profile?.sandboxVcpus ?? null,
      ...failure(error),
    });
    return { sandbox, profile };
  }
  return { sandbox: await ctx.getSandbox(environment), profile };
}

/**
 * Whether a GitHub turn ran on a closed PR, such as a reply after the merge.
 * The channel ended the PR's sessions when it closed, so no later event ends
 * this one. The session's auth names the repository, as the verified webhook
 * gives it. A failed read counts as open, so an open PR's next review still
 * resumes its sandbox.
 */
async function closedPullRequest(ctx: HookContext): Promise<boolean> {
  const conversation = prConversation(ctx.channel.continuationToken);
  if (!conversation) return false;
  try {
    const repo = repoName(ctx.session.auth.current, conversation.repositoryId);
    const pr = await githubJson<{ state: string }>(
      `/repos/${repo}/pulls/${conversation.pr}`,
    );
    return pr.state === "closed";
  } catch {
    return false;
  }
}

/**
 * Stops the session's sandbox when a turn ends, so Vercel bills no idle sandbox
 * between reviews. The next turn resumes it, with its files. After a turn on a
 * closed PR, it deletes the sandbox and its snapshots instead, and a later turn
 * starts a new sandbox. Eve's GitHub channel opens the sandbox at the start of
 * each GitHub turn, and checkout_pr opens it in a review from the API, such as
 * an eval. In any other turn the sandbox was not opened, and a stop would start
 * it. A failed stop is logged, and the sandbox stops at its timeout.
 */
export async function stopSandbox(
  ctx: HookContext,
  turnId: string,
  closed: typeof closedPullRequest = closedPullRequest,
) {
  if (ctx.channel.kind !== "channel:github" && openedIn.get() !== turnId) {
    return;
  }
  const line = { sessionId: ctx.session.id, turnId };
  try {
    const sandbox = await ctx.getSandbox(environment);
    if (cliReviewId(ctx) || (await closed(ctx))) {
      await sandbox.delete();
      logLine("info", "sandbox.deleted", { ...line, sandbox: sandbox.name });
      return;
    }
    await sandbox.stop();
    logLine("info", "sandbox.stopped", { ...line, sandbox: sandbox.name });
  } catch (error) {
    logLine("warn", "sandbox.stop_failed", { ...line, ...failure(error) });
  }
}
