import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  cliReview,
  cliReviewId,
  eligiblePredecessor,
} from "../lib/cli-reviews";
import { notReviewed, snapshotSchema } from "../lib/cli-snapshot";
import { sandboxToken } from "../lib/github";
import { thenInstall } from "../lib/install";
import { linearIssueKeys, noteLinear } from "../lib/linear-issues";
import { listChange } from "../lib/related";
import { openReviewSandbox } from "../lib/sandbox";
import { runtimeScript } from "../sandbox";

// Git objects reconstruct the tree without following uploaded paths on the
// server. checkout then runs in the credential-free review sandbox. A generated
// file arrives as its blob hash only, and the tree's own .gitattributes must
// mark it linguist-generated. After both trees pass, a replace ref gives each
// blob that is still missing placeholder content, so the tree keeps its SHA
// and checkout and diff still work.
export const generatedPlaceholder =
  "AIR left out this file because Git marks it linguist-generated. It was not reviewed.\n";
export const snapshotScript = `import base64,json,subprocess
from pathlib import Path
s=json.load(open('/tmp/air-snapshot.json'))
def git(*args,data=None):
 return subprocess.check_output(['git','-C','/workspace',*args],input=data).decode().strip()
def apply(base,manifest):
 git('read-tree',base)
 generated=manifest.get('generated',[])
 for f in manifest['files']+generated:
  git('update-index','--force-remove','--',f['path'])
 for f in manifest['files']:
  if f['content'] is not None:
   blob=git('hash-object','-w','--stdin',data=base64.b64decode(f['content'],validate=True))
   git('update-index','--add','--cacheinfo',f['mode'],blob,f['path'])
 for f in generated:
  git('update-index','--add','--cacheinfo',f['mode'],f['hash'],f['path'])
 tree=git('write-tree','--missing-ok')
 if tree != manifest['treeSha']: raise RuntimeError('Snapshot tree does not match manifest')
 changed=subprocess.check_output(['git','-C','/workspace','diff-tree','--no-commit-id','--no-renames','--name-only','-r','-z',base,tree]).decode().split('\\0')
 if set(filter(None,changed)) != {f['path'] for f in manifest['files']+generated}: raise RuntimeError('Snapshot paths do not match the actual diff')
 if generated:
  if any(f['path'].split('/')[-1]=='.gitattributes' for f in generated): raise RuntimeError('A .gitattributes file must upload its content')
  marks=git('-c','core.attributesFile=/dev/null','check-attr','--cached','-z','linguist-generated','--',*[f['path'] for f in generated]).split('\\0')
  if any(v not in ('set','true') for v in marks[2::3]): raise RuntimeError('A generated file is not marked linguist-generated in the snapshot tree')
 return tree
generated=[]
if s.get('baseSnapshot'):
 base=s['baseSnapshot']
 tree=apply(base['anchorSha'],base)
 generated+=base.get('generated',[])
 commit=git('hash-object','-w','-t','commit','--stdin',data=base64.b64decode(base['commit'],validate=True))
 if commit != s['baseSha'] or git('rev-parse',commit+'^{tree}') != tree: raise RuntimeError('Comparison commit does not match manifest')
 Path('/workspace/.git/shallow').write_text(commit+'\\n')
tree=apply(s['baseSha'],s)
generated+=s.get('generated',[])
replaced=set()
for f in generated:
 if f['hash'] not in replaced and subprocess.run(['git','-C','/workspace','cat-file','-e',f['hash']]).returncode:
  replaced.add(f['hash'])
  git('update-ref','refs/replace/'+f['hash'],git('hash-object','-w','--stdin',data=${JSON.stringify(generatedPlaceholder)}.encode()))
head=git('-c','user.name=AIR','-c','user.email=review-agent@localhost','-c','commit.gpgsign=false','commit-tree',tree,'-p',s['baseSha'],data=b'AIR local snapshot\\n')
git('-c','core.hooksPath=/dev/null','checkout','-q','--detach','-f',head)
hidden=[e.split('\\t',1)[1] for e in git('ls-files','-s','-z').split('\\0') if e and e.split()[1] in replaced]
if hidden: git('update-index','--skip-worktree','--',*hidden)
print(head)
`;

export default defineTool({
  description:
    "Load the immutable local snapshot attached to this authenticated CLI turn. Returns the comparison commits, repository rules, instructions, linearIssues (the Linear issue keys that the branch and instructions name, or null when this deployment has no Linear tools), runtime profile, changedSymbols (the names that the change defines), and calledNames (the names that the changed code calls, with the count of other files that hold each). Call `related` with a name to see its definitions and users. It starts the profile's install command in the background, and `install` gives that command and the folder that holds its `output` and its `exit` file. It returns `diff`, the whole diff from the merge base to the head, which it reads before that install runs the change's code. When `diff` is null, `note` gives the reason, and no install started. Never supplies a GitHub PR number. Each file in generatedFiles is generated, and its checkout or its deleted base content is a placeholder: do not review it. A command that reads such a file can fail because of the placeholder. Do not report that failure as a finding.",
  inputSchema: z.object({}),
  execute: thenInstall(async (_input, ctx) => {
    const id = cliReviewId(ctx);
    const review = id ? await cliReview(id) : null;
    if (
      !review?.payload ||
      review.actor !== ctx.session.auth.current?.principalId
    )
      throw new Error("This turn has no authorized local snapshot.");
    const snapshot = snapshotSchema.parse(review.payload);
    const { sandbox, profile } = await openReviewSandbox(
      ctx,
      snapshot.repo,
      review.configuration?.profile,
    );
    const token = await sandboxToken(snapshot.repo);
    await sandbox.setNetworkPolicy({
      allow: {
        "*": [],
        "github.com": [
          {
            transform: [
              {
                headers: {
                  Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
                },
              },
            ],
          },
        ],
      },
    });
    try {
      const fetched = await sandbox.run({
        command: `set -eu\ncd /workspace\ngit init -q\ngit remote remove origin >/dev/null 2>&1 || true\ngit remote add origin https://github.com/${snapshot.repo}.git\nGIT_TERMINAL_PROMPT=0 git -c core.hooksPath=/dev/null fetch -q --depth 1 origin ${snapshot.baseSnapshot?.anchorSha ?? snapshot.baseSha}`,
      });
      if (fetched.exitCode !== 0)
        throw new Error("AIR could not fetch the selected base commit.");
    } finally {
      await sandbox.setNetworkPolicy("allow-all");
    }
    await Promise.all([
      sandbox.writeTextFile({
        path: "/tmp/air-snapshot.json",
        content: JSON.stringify(snapshot),
      }),
      sandbox.writeTextFile({
        path: "/tmp/air-snapshot.py",
        content: snapshotScript,
      }),
    ]);
    const loaded = await sandbox.run({
      command:
        "python3 /tmp/air-snapshot.py && rm /tmp/air-snapshot.json /tmp/air-snapshot.py",
    });
    const headSha = loaded.stdout.trim().split("\n").at(-1) ?? "";
    if (loaded.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(headSha))
      throw new Error("AIR could not verify and load the snapshot.");
    let runtimeError: string | null = null;
    if (profile) {
      const runtime = await sandbox.run({
        command: [
          "set -euo pipefail",
          ...runtimeScript(
            profile.nodeVersion,
            profile.packageManager,
            // An older pinned profile has no Rust toolchain.
            profile.rustToolchain ?? null,
          ),
        ].join("\n"),
      });
      if (runtime.exitCode !== 0)
        runtimeError = `Runtime installation failed with exit ${runtime.exitCode}.`;
    }
    const rules = await sandbox.run({
      command: "cat /workspace/AGENTS.md 2>/dev/null || true",
    });
    const names = await listChange(
      sandbox,
      ctx.session.id,
      snapshot.baseSha,
      headSha,
    );
    const generatedFiles = notReviewed(snapshot);
    const linearIssues = linearIssueKeys([
      snapshot.branch,
      snapshot.instructions,
    ]);
    noteLinear(ctx.session.turn.id, { keys: linearIssues ?? [] });
    const prior = review.predecessorId
      ? eligiblePredecessor(
          await cliReview(review.predecessorId),
          review.actor,
          review,
        )
      : null;
    return {
      ...(prior?.result && {
        predecessor: {
          reviewId: prior.id,
          tree: prior.treeSha,
          sameTree: prior.treeSha === snapshot.treeSha,
          findings: prior.result.findings.map((f) => ({
            location: f.location,
            trigger: f.trigger,
            closingChecks: f.closingChecks,
            advice: f.fix,
          })),
        },
      }),
      path: "/workspace",
      repository: snapshot.repo,
      baseSha: snapshot.baseSha,
      headSha,
      snapshotTree: snapshot.treeSha,
      changedFiles: snapshot.files.map((file) => file.path),
      changedSymbols: names?.changedSymbols ?? null,
      moreChangedSymbols: names?.moreChangedSymbols ?? null,
      calledNames: names?.calledNames ?? null,
      moreCalledNames: names?.moreCalledNames ?? null,
      ...(generatedFiles.length && { generatedFiles }),
      rootAgentsMd: rules.stdout,
      instructions: snapshot.instructions,
      linearIssues,
      profile,
      runtimeError,
    };
  }),
});
