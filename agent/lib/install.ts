import { randomUUID } from "node:crypto";
import { defineState } from "eve/context";
import type { ToolContext } from "eve/tools";
import { environment } from "../sandbox";
import { cliReviewId } from "./cli-reviews";
import { logLine } from "./log";
import { quote } from "./related";
import { markInstall } from "./sandbox";
import type { Profile } from "./settings";

const WAIT_SECONDS = 180;
const OUTPUT_BYTES = 4_000;
const MAX_DIFF = 100_000;

interface Checkout {
  repository: string;
  baseSha: string;
  headSha: string;
  profile: Profile | null;
  pullRequest?: number;
  conflicts?: string[];
  changedSince?: string[] | null;
}

// The install that the session's last checkout started. Its folder holds its
// output, and its exit file with the exit code and the seconds.
const started = defineState<{
  turnId: string;
  folder: string;
  repository: string;
  pullRequest: number | null;
} | null>("review-agent.install", () => null);

const checkingOut = new Set<string>();

/**
 * Wraps a checkout tool so that the profile's install runs in the background
 * when the checkout returns. An install runs the PR's lifecycle
 * scripts, so no process of it can run while the firewall adds a GitHub token.
 * The install starts after the checkout's last step, and openReviewSandbox
 * stops its VM before the next checkout's first step. Eve runs the tool calls
 * of one step at the same time, so a checkout beside another one is refused.
 *
 * Those scripts can also change what Git shows in the sandbox. So the diff
 * leaves the sandbox in the checkout's result before the install starts, and
 * without a diff in the result, no install starts.
 *
 * A later review reads only what changed since the last reviewed head, and its
 * sandbox has the last install's packages. So it gets no diff and no install.
 */
export function thenInstall<I, O extends Checkout>(
  checkout: (input: I, ctx: ToolContext) => Promise<O>,
) {
  return async (input: I, ctx: ToolContext) => {
    const id = ctx.session.id;
    if (checkingOut.has(id))
      throw new Error("Another checkout runs now. Use its result.");
    checkingOut.add(id);
    try {
      started.update(() => null);
      const result = await checkout(input, ctx);
      if (result.conflicts?.length)
        return { ...result, diff: null, install: null };
      if (result.changedSince)
        return {
          ...result,
          diff: null,
          install: null,
          note: "This is a later review, so no install started. Read the diff that the later-review rules name before you run the install.",
        };
      const diff = await wholeDiff(ctx, result);
      if (diff === null)
        return {
          ...result,
          diff,
          install: null,
          note: `The diff has more than ${MAX_DIFF} characters or Git could not read it, so no install started. Read the whole diff before you run the install.`,
        };
      const command = result.profile?.installCommand;
      const folder = command && (await startInstall(ctx, command, result));
      return { ...result, diff, install: folder ? { command, folder } : null };
    } finally {
      checkingOut.delete(id);
    }
  };
}

/**
 * The diff from the merge base to the head, or null when it is longer than
 * MAX_DIFF or Git fails. The PR's .gitattributes can make Git show a text file
 * as binary, and its .gitmodules can leave a submodule out, so the options undo
 * both. diff-tree reads no display setting of the Git config.
 */
async function wholeDiff(
  ctx: ToolContext,
  { baseSha, headSha }: Checkout,
): Promise<string | null> {
  const sandbox = await ctx.getSandbox(environment);
  const { exitCode, stdout } = await sandbox.run({
    command: `set -o pipefail; cd /workspace && base=$(git merge-base ${baseSha} ${headSha}) && git -c core.hooksPath=/dev/null diff-tree -r -p -M --text --no-ext-diff --no-textconv --ignore-submodules=none $base ${headSha} | head -c ${4 * MAX_DIFF + 1}`,
    signal: ctx.abortSignal,
  });
  return exitCode === 0 && stdout.length <= MAX_DIFF ? stdout : null;
}

/**
 * Returns the install's folder, or null when no install started, so the review
 * runs the command itself. The SDK can send a launch again after a lost
 * response, so a launch that finds its folder starts no second install. A
 * launch that throws can have started one, so that fails the checkout, and the
 * next checkout stops it.
 */
async function startInstall(
  ctx: ToolContext,
  command: string,
  { repository, pullRequest }: Checkout,
) {
  const folder = `/tmp/install-${randomUUID()}`;
  const job = `bash -lc ${quote(command)} >${folder}/output 2>&1; echo "$? $SECONDS" >${folder}/exit`;
  const target = { repository, pullRequest: pullRequest ?? null };
  const sandbox = await ctx.getSandbox(environment);
  const vm = await markInstall(sandbox).catch(() => null);
  const launched = await vm?.runCommand({
    cmd: "bash",
    args: [
      "-c",
      `mkdir ${folder} && { setsid bash -c ${quote(job)} </dev/null >/dev/null 2>&1 & }; [ -d ${folder} ]`,
    ],
    cwd: "/workspace",
    env: { AI_AGENT: "eve" },
    signal: ctx.abortSignal,
  });
  if (launched?.exitCode !== 0) {
    logLine("warn", "install.unstarted", {
      sessionId: ctx.session.id,
      ...target,
    });
    return null;
  }
  const turnId = ctx.session.turn.id;
  started.update(() => ({ turnId, folder, ...target }));
  return folder;
}

/**
 * Waits for the install that this turn's checkout started, and reads its end.
 * The PR controls the output, so no code decides anything from it.
 */
export async function installResult(ctx: ToolContext) {
  const install = started.get();
  if (install?.turnId !== ctx.session.turn.id) return null;
  const { folder, repository, pullRequest } = install;
  const sandbox = await ctx.getSandbox(environment);
  const { stdout } = await sandbox.run({
    command: `while [ ! -s ${folder}/exit ] && [ $SECONDS -lt ${WAIT_SECONDS} ]; do sleep 1; done; echo "$(head -1 ${folder}/exit 2>/dev/null)"; tail -c ${OUTPUT_BYTES} ${folder}/output`,
    signal: ctx.abortSignal,
  });
  const [exit, ...lines] = stdout.split("\n");
  const output = lines.join("\n");
  const end = /^(\d+) (\d+)$/.exec(exit);
  if (!end) return { running: true, folder, output };
  const [exitCode, seconds] = end.slice(1).map(Number);
  logLine("info", "install.finished", {
    sessionId: ctx.session.id,
    repository,
    pullRequest,
    reviewId: cliReviewId(ctx) ?? null,
    exitCode,
    seconds,
  });
  return { exitCode, seconds, output };
}
