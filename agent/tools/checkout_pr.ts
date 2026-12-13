import { defineTool } from "eve/tools";
import { z } from "zod";
import { cliReviewId } from "../lib/cli-reviews";
import { reviewedHeads } from "../lib/db/reviews";
import { prText, sandboxToken } from "../lib/github";
import { thenInstall } from "../lib/install";
import { linearIssueKeys, noteLinear } from "../lib/linear-issues";
import { logLine } from "../lib/log";
import { listChange } from "../lib/related";
import { filesChangedSince, sha } from "../lib/review";
import { openReviewSandbox } from "../lib/sandbox";
import { reviewTarget, throughLastUser } from "../lib/target";
import { runtimeScript } from "../sandbox";

// Copies Eve's internal checkoutGitHubRepository: the token is added at the
// sandbox firewall, so it never enters the sandbox. The token can only read,
// and the policy is reset after the fetch, so later commands cannot use it.
// agent/hooks/review-records.ts starts the review record from this result.
export default defineTool({
  description:
    "Check out the head SHA of the pull request that the newest message names in /workspace, fetch its base SHA, list the files where the head conflicts with the base, and return the PR's full body and, in `linearIssues`, the Linear issue keys that the PR names, or null when this deployment has no Linear tools. It reads the repository, the PR number, and both SHAs from that message. With sinceSha, also fetch that earlier head and list the PR's files that changed since it. It also installs the Node version, the package manager, and the Rust toolchain of the repository's profile, and returns the profile with its install and test commands. In a full review of a head without a conflict, it starts the install command in the background, and `install` gives that command and the folder that holds its `output` and its `exit` file. It returns `diff`, the whole diff from the merge base to the head, which it reads before that install runs the change's code. When `diff` is null, such as when changedSince is a list, `note` gives the reason, and no install started. It also returns changedSymbols, the functions, classes, types, and constants that the change defines or is inside, and calledNames, the names that the changed code calls with the count of other files that hold each; call `related` with a name to see its definitions and users. When changedSince is not null, both lists come from its files only.",
  inputSchema: z.object({
    sinceSha: z
      .string()
      .optional()
      .describe(
        "The last reviewed head from <reviewed_heads>. Leave it out when no earlier review checked a head.",
      ),
  }),
  label: {
    start: () => "Check out the pull request",
    complete: (
      _input,
      out: { repository: string; pullRequest: number; headSha: string },
    ) =>
      `Checked out ${out.repository}#${out.pullRequest} at ${out.headSha.slice(0, 9)}`,
  },
  execute: thenInstall(async (input, ctx) => {
    if (cliReviewId(ctx))
      throw new Error("Use checkout_snapshot for a CLI review.");
    // The model copies no SHA of the PR. A model that dropped a
    // character of the base SHA judged the SHA malformed and ended the review.
    // So the tool reads the target that routes the turn: the channel's blocks
    // on a GitHub turn, never a comment, and the request on an API turn.
    const session = ctx.session.auth.current?.attributes.repository;
    const named = reviewTarget(
      throughLastUser(ctx.messages),
      typeof session === "string" ? "channel:github" : undefined,
    );
    if (!named || named.pr === null) {
      throw new Error(
        "The newest message names no pull request to check out: it needs the repository, the PR number, the base SHA, and the head SHA.",
      );
    }
    const {
      repo: repository,
      pr: pullRequest,
      base: baseSha,
      head: headSha,
    } = named;
    // A GitHub turn checks out only the repository that its verified webhook
    // names (defaultGitHubAuth), so PR text cannot point the token at another
    // repository of an installation.
    if (
      typeof session === "string" &&
      session.toLowerCase() !== repository.toLowerCase()
    ) {
      throw new Error(`This session reviews ${session}, not ${repository}.`);
    }
    // On a GitHub turn, the review records name the last reviewed head, so the
    // model copies no SHA and the head is always fetched for a fix review's
    // two-head test. When the records cannot be read, and on an API turn, the
    // model's value stands. A miscopied sinceSha makes the review a full
    // review, not a failed checkout, and only a full SHA reaches the shell.
    const recorded =
      typeof session === "string"
        ? await reviewedHeads(repository, pullRequest).then(
            (reviewed) => reviewed.at(-1)?.head,
            () => undefined,
          )
        : undefined;
    const sinceSha =
      recorded ??
      (sha.safeParse(input.sinceSha).success ? input.sinceSha : undefined);
    const token = await sandboxToken(repository);
    // Only a GitHub turn reads the live body. An API turn, such as an eval of
    // a past head, would read a body written after that head, so it
    // gets null and uses the body in its message.
    const text =
      typeof session === "string" ? prText(repository, pullRequest) : null;
    const auth = [
      {
        transform: [
          {
            headers: {
              Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
            },
          },
        ],
      },
    ];
    const { sandbox, profile } = await openReviewSandbox(ctx, repository);
    // The profile's Node, package manager, and Rust toolchain. The install runs
    // after a reset of the firewall, in case the channel could not clear Eve's
    // token: PR code in the sandbox can replace the npm, rustup, and curl that
    // it runs. Without the profile, the review runs on the sandbox's runtime. A
    // failed install is logged, as a failed resize is, and the review runs on
    // the sandbox's runtime and names the error in its summary.
    let runtimeError: string | null = null;
    if (profile) {
      await sandbox.setNetworkPolicy("allow-all");
      const runtime = await sandbox.run({
        command: [
          "set -euo pipefail",
          ...runtimeScript(
            profile.nodeVersion,
            profile.packageManager,
            profile.rustToolchain,
          ),
        ].join("\n"),
      });
      if (runtime.exitCode !== 0) {
        runtimeError = `Exit ${runtime.exitCode}: ${runtime.stderr.trim().slice(-500)}`;
        logLine("warn", "sandbox.runtime_failed", {
          sessionId: ctx.session.id,
          repository,
          nodeVersion: profile.nodeVersion,
          packageManager: profile.packageManager,
          rustToolchain: profile.rustToolchain,
          exitCode: runtime.exitCode,
        });
      }
    }
    await sandbox.setNetworkPolicy({
      allow: { "*": [], "github.com": auth, "codeload.github.com": auth },
    });
    try {
      const result = await sandbox.run({
        command: [
          "set -euo pipefail",
          "cd /workspace",
          "git init -q",
          "git remote remove origin >/dev/null 2>&1 || true",
          `git remote add origin https://github.com/${repository}.git`,
          `GIT_TERMINAL_PROMPT=0 git fetch -q --depth 200 origin ${headSha} ${baseSha}`,
          `git checkout -q --detach ${headSha}`,
          `git merge-base ${baseSha} ${headSha} >/dev/null || GIT_TERMINAL_PROMPT=0 git fetch -q --unshallow origin`,
          `git diff --stat ${baseSha}...${headSha} | tail -1`,
        ].join("\n"),
      });
      if (result.exitCode !== 0) {
        throw new Error(
          `Checkout failed (exit ${result.exitCode}): ${result.stderr}`,
        );
      }
      const rules = await sandbox.run({
        command: "cat /workspace/AGENTS.md 2>/dev/null || true",
      });
      // Orders this review's head among the PR's other reviewed heads.
      const committed = await sandbox.run({
        command: `git -C /workspace show -s --format=%cI ${headSha}`,
      });
      // A head that conflicts with its base is not the code that would merge,
      // and the sync that resolves the conflict pushes a new head. merge-tree
      // exits 1 on a conflict and lists each conflicted file after the tree.
      // -z ends each name with NUL and leaves non-ASCII paths unquoted.
      const merge = await sandbox.run({
        command: `git -C /workspace merge-tree --write-tree --name-only --no-messages -z ${baseSha} ${headSha}`,
      });
      // A later review checks the PR's files that changed since the last
      // reviewed head. The head is fetched while the token is allowed, with
      // enough history to find its merge base after a force-push. A head that
      // GitHub no longer has, or a miscopied sinceSha, leaves changedSince
      // null, and the review is a full review.
      let changedSince: string[] | null = null;
      const since = sinceSha
        ? await sandbox.run({
            command: `cd /workspace && { git cat-file -e ${sinceSha}^{commit} 2>/dev/null || GIT_TERMINAL_PROMPT=0 git fetch -q --depth 200 origin ${sinceSha}; }`,
          })
        : null;
      if (since?.exitCode === 0) {
        const names = (range: string) =>
          sandbox.run({
            command: `git -C /workspace diff --name-only --no-renames -z ${range}`,
          });
        const atHead = await names(`${baseSha}...${headSha}`);
        const atSince = await names(`${baseSha}...${sinceSha}`);
        const changed = await names(`${sinceSha} ${headSha}`);
        if ([atHead, atSince, changed].every((r) => r.exitCode === 0)) {
          changedSince = filesChangedSince(
            `${atHead.stdout}\0${atSince.stdout}`,
            changed.stdout,
          );
        }
      }
      const names = await listChange(
        sandbox,
        ctx.session.id,
        baseSha,
        headSha,
        changedSince,
      );
      const pull = await text;
      const linearIssues = linearIssueKeys(
        pull ? [pull.title, pull.branch] : [],
        pull?.body,
      );
      if (pull) noteLinear(ctx.session.turn.id, { keys: linearIssues ?? [] });
      return {
        path: "/workspace",
        repository,
        pullRequest,
        baseSha,
        headSha,
        headCommittedAt: committed.stdout.trim(),
        diffStat: result.stdout.trim(),
        conflicts:
          merge.exitCode === 1
            ? merge.stdout.split("\0").slice(1).filter(Boolean)
            : [],
        sinceSha: sinceSha ?? null,
        changedSince,
        changedSymbols: names?.changedSymbols ?? null,
        moreChangedSymbols: names?.moreChangedSymbols ?? null,
        calledNames: names?.calledNames ?? null,
        moreCalledNames: names?.moreCalledNames ?? null,
        rootAgentsMd: rules.stdout,
        prBody: pull?.body ?? null,
        linearIssues,
        profile,
        runtimeError,
      };
    } finally {
      await sandbox.setNetworkPolicy("allow-all");
    }
  }),
});
