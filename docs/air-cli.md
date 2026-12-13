# AIR CLI

AIR is the part of the Review Agent that reviews local work, and `air` is its command.
It reviews commits or uncommitted changes in a sandbox without a push, PR, or CI dispatch.
Model calls and sandbox execution still incur costs.

## Install and sign in

Use Node 24 or newer. Install from the Review Agent checkout:

```sh
npm install --global ./cli
cd /path/to/repository
air login --server https://reviews.example.com
air whoami
```

Give `--server` the address of your team's admin. The CLI keeps it for the next sign-in.
Approve the browser request only when its request ID matches your terminal.
If sign-in opens another page, return to the approval URL printed in the terminal.
The credential expires 30 days after its last use, so regular use keeps the terminal signed in. `air logout` revokes it.
An expired or missing terminal credential gets HTTP 401. A coding agent cannot sign in, so it asks a person to run `air login`.
The CLI stores credentials outside repositories with file permissions of `0600`.

Each reply of the AIR routes, also an error reply, carries the version of `cli/package.json` that the deployment holds in the `x-air-cli-version` header.
When that version is higher than the CLI's own, `air` prints one line on stderr for each command: `A newer AIR CLI (<version>) is available. Update it with: npm install --global ./cli in a current checkout of the review agent.`
Stdout and exit codes do not change. An equal or lower version, or a reply without the header, prints nothing. The CLI does not update itself.
A test fails when `cli/air.mjs` or `cli/snapshot.mjs` changes until the test's recorded version and hash are updated. Raise the `cli/package.json` version when you update them.

Repositories must have an origin on github.com and be enrolled in AIR.
The GitHub App must list the repository. Starting, canceling, and linking require write access.
Fetching a report requires its request owner and current repository access.
The admin report also permits the repository's existing authorized readers.

## Service authentication

Vercel services use their own Production OIDC identity instead of a human browser login.
In AIR Settings, a repository writer adds the service's `prj_…` ID to **CLI service projects**.
An empty list authorizes no service. AIR verifies Vercel's signature, issuer, audience, team ID, project ID, environment, and expiry.
AIR accepts only projects of the Vercel team that runs the deployment, in both Vercel issuer modes (team and global).
User identities, Preview tokens, Development tokens, and other teams are refused.
Removing the project grant stops subsequent requests, including reads and cancellation.
Services retain the repository's enrollment, budget, and review policy. They cannot change settings or replace the PR gate.

For trusted processes outside a sandbox, supply the current OIDC bearer in `AIR_TOKEN` and use `air whoami`.
For long-running processes, use `AIR_TOKEN_FILE` with a private regular file (mode 0600). The caller renews the provider token and replaces this file before expiry. AIR reads it for each request, including polling and cancellation. `AIR_TOKEN` is fixed for one process and suits short calls or separately resumed requests.
Do not print the bearer or save it in a repository. Set `AIR_SERVER` to the address of your team's admin.
For a worker behind a firewall that adds its identity, set `AIR_AUTH=brokered`.
The worker receives no credential and does not run `air login`.
Service authentication never modifies a saved human terminal credential. Service logout is controlled by the provider and repository grant.
`GET /eve/v1/air/whoami?repo=owner/name` checks repository access and reports whether policy permits a new review without starting one.

## Select the work

A review continues from your newest completed review of the same repository, branch, mode, and base. It carries that review's closing checks, and AIR prints that review's ID, also when you resume the request. `air review --fresh` starts without it. `air review --predecessor ID` names another review, with the same four conditions. AIR verifies the new snapshot before returning historical advice. Each check still needs evidence on the current tree. Local reports do not settle GitHub findings.

```sh
air review
air review --base origin/main
air review --committed
air review --staged
air review --instructions "Check the retry behavior"
air review --committed --base origin/main --issue ENG-2035
```

The default includes branch commits, staged edits, unstaged edits, and nonignored untracked files.
It compares the resulting tree with the merge base of HEAD and origin's default branch.
If origin's default reference is unavailable, specify `--base`.
`--committed` excludes uncommitted work. `--staged` compares the index with HEAD and cannot use `--base`.
During a PR round with a clean worktree, use `--committed` against the actual PR base.
Commit each complete fix batch before that run. Otherwise, use the default working snapshot to include uncommitted candidate work.

`--issue` names the canonical Linear issue, including its current decisions and comments, for the shared reviewer instructions.
The client retains that identifier with the snapshot's instructions and normalizes it to uppercase.
Use `--instructions` for additional intent or local test evidence with its commit, command, and result.
The reviewer still checks applicable behavior. When Linear is unavailable, it continues and reports the missing context.
Resume preserves the original issue and instructions. Changing either requires a new review.

Capture preserves the index, branch, and working files. It writes Git objects and uses a private temporary index.
AIR reconstructs the snapshot and verifies its complete Git tree before running checks.
The server fetches an origin ancestor. When the selected base exists only locally, the upload also carries its commit and tree changes.
AIR verifies the comparison commit and both trees before review. Local commits and files do not need to exist on GitHub.
The local checkout must have at least one origin branch reference for that ancestor.

Empty changes start no review. Uploads have a 3 MB limit and at most 1,000 changed files.
AIR does not upload the content of a changed file that Git marks `linguist-generated`, such as a migration snapshot.
Capture reads the attribute only from the `.gitattributes` files in the captured tree. `.git/info/attributes` and `core.attributesFile` do not change it.
AIR sends only the file's blob hash. A `.gitattributes` file always uploads its content.
The sandbox checks the attribute in the same tree, rebuilds the tree, and gives the file a placeholder. So an exact PR link still works.
The report lists these files under "Not reviewed (generated)". A change with only generated files starts no review.
The list also names a deletion of a generated file that an unpublished local base added, because AIR has no content of that file.
AIR also leaves out the content of the generated files that an unpublished local base changed. The report lists them under "Not reviewed (generated), from the uploaded base".
Changed symlinks and submodules are unsupported and stop capture.
Common credential paths and generated directories stop capture before upload.
Credential configuration files such as `.npmrc`, `.netrc`, and `.pypirc` are refused even when their contents are harmless.
These exclusions use path checks and do not detect every secret embedded in source.
Working capture applies Git's built-in content conversion, including line endings and encoding.
It honors Git's file-mode setting. It stops when assume-unchanged or skip-worktree flags can hide edits.
It disables external clean filters before inspection and refuses affected files. Use `--staged` or `--committed` for those files.
An unchanged filtered file can also appear changed after a timestamp update. Working capture then stops safely. Use `--staged` or `--committed`.

## Results and automation

```sh
air review --json > review.json
air review --jsonl > /tmp/air-events.jsonl
air review --agent
air review --fail-on high
air review status --json
air review show REVIEW_ID
air review --resume REVIEW_ID
```

With `--json`, stdout contains one final report and stays empty until completion.
Keep stderr because it carries the resume ID and progress from the start.
`--jsonl` streams newline-delimited JSON to stdout. It cannot combine with another output mode.
Its `review.requested` event carries the saved ID before submission.
Later events are `review.status`, `review.result`, `review.error`, and `review.cancel_requested` as applicable.
An early ID identifies a recoverable request, not proof that AIR accepted or completed it.
`--text` and `--agent` select plain text.
Save diagnostics outside the checkout or in an ignored directory to avoid changing the candidate.
Reports include the snapshot, findings, evidence, commands, model, estimated model cost, and PR links.
`status` compares current contents, comparison base, scope, instructions, and reviewer configuration with the last request from this repository.
AIR pins routing rules and the runtime profile when it accepts a snapshot.
AIR retains billed usage when pricing is unavailable. A repository with a monthly budget pauses new reviews until the saved usage can be priced.
Configuration changes make the earlier result stale. An unreadable configuration cannot establish a match.
A matching commit alone does not prove that uncommitted work has a review.
Run status directly and capture its exit code. Piping through another command can hide that code.

The CLI saves the request ID and immutable snapshot before submission. The pending snapshot is a private local file with `0600` permissions.
After a lost connection, resume that ID instead of starting another review. Resume retries the original admission when needed, then retrieves its result.
The client removes its pending snapshot after AIR confirms the reservation. It never reuses that snapshot with another server.
Polling retries uncertain delivery at the same review address. A durable turn claim cancels duplicates before model execution without changing the original result.
Polling also retries a pending cancellation. Both actions require current write access.
If delivery failed before Eve created a session, cancellation can remain pending until the request expires after one hour.
That request cannot run a model while its saved status is cancelling. A later delivered turn cancels before review.
Press Ctrl+C to request cancellation. Query the saved ID to confirm the terminal outcome.

| Exit | Meaning |
| --- | --- |
| 0 | Review completed. Findings can still exist. |
| 1 | Findings reached an explicit `--fail-on high` or `--fail-on medium` threshold. |
| 2 | Invalid command, unavailable access, failed review, or incomplete result. |
| 3 | `status` found a running review. |
| 4 | `status` found no matching current snapshot. |
| 130 | The client requested cancellation after interruption. |

## Links to later PRs

AIR links every CLI review from the same repository and branch when a PR opens.
PR updates refresh those links, including while repository policy starts no new review.
A review that finishes after its PR opens links itself too.
While that review runs, `links` can remain empty. Check the completed report before requesting an explicit link.
The CLI report shows its linked PRs. The normal PR review links up to 20 recent CLI reports.
The database retains links for all associated reports.

An exact link requires the same complete Git tree and merge base. Staged-only reviews remain related context.
Earlier snapshots keep their links and identify the head used for comparison.
A matching tree and base also reconnect a renamed branch's review sequence automatically.
Different content, a changed base, and later pushes never inherit an exact result for the new head.
Report reads and PR publication refresh the comparison against GitHub's current base.
If GitHub cannot confirm the comparison, the report shows related context instead of exact coverage.
Association refreshes have a ten-second deadline. A stalled refresh cannot hold normal PR publication.
CI checks still run under the repository's existing policy.

A clean review stands in for the PR review of the same content. AIR concludes the head's `Review Agent` check from your report, and starts no PR review, when all of these hold:

- A PR event would start a review under the repository's policy.
- A person's completed review has the tree and the merge base of the PR's head, and it is not a staged review.
- That review has no finding, a score of 5, and no file under "Not reviewed (generated)", also not from the uploaded base.
- The repository's configuration did not change since that review.
- Each other review of that tree and base completed with a result and no finding. A staged review counts here, and so does a review that still runs or whose cancel is pending.
- The PR's last PR review reported no finding. After a PR review with findings, the PR review of your fix runs, because it runs each finding's closing checks and resolves its thread.
- No PR review of the PR is running or waiting to start. Such a review can still report findings, so the PR review of your new head runs after it.
- The head has no run of the check yet.

The check links the report and concludes under the repository's gate. A comment that names the GitHub App still starts a PR review. A service's review never concludes a check.

A later PR event for that head starts no PR review while your report still meets these conditions. When a later review of the same content reports a finding, or the repository's review settings change, the next such event starts the PR review.

If a renamed branch has no matching final snapshot, link a report explicitly:

```sh
air review link REVIEW_ID --pr PR_NUMBER
```

Explicit linking uses the same content comparison. It cannot force an exact result.
Fork branch names do not establish a link. This release supports PRs from branches in the enrolled repository.

## Service operation

The CLI uses `/eve/v1/air/*` on the same deployment as AIR.
Browser approval reuses the existing admin sign-in. No new provider credential is required.
Off, paused, unenrolled, and over-budget repositories start no CLI review.
CLI model costs contribute to the repository monthly limit. CLI requests do not consume the PR review limit.
Gateway calls use `review-agent:<environment>:cli`, separate from PR review calls, with the shared `project:review-agent` and `stage:<stage>` tags.

CLI reviews use the existing reviewer, runtime profile, optional context, refusal handling, and per-review model limit.
When local author metadata is unavailable, routing uses AIR's existing unknown-author rule.
CLI and PR reviews share the core reviewer instructions and routing rules.
Their available context differs, including PR history and author metadata. Separate runs can also find different defects.
A local 5/5 does not guarantee a PR 5/5 for other content.
CLI records do not enter PR finding history. Only a clean review of the head's tree and merge base concludes a PR head's check, as "Links to later PRs" says.

Each terminal review deletes its sandbox and snapshots. The CLI record drops its uploaded payload at completion.
Review evidence can retain source excerpts.
The daily memory job also removes abandoned source uploads older than 24 hours.
Review reports remain available under repository authorization.

For local development, run the app's documented setup, then use localhost consistently:

```sh
pnpm dev:admin
air login --server http://localhost:2002 --no-browser
```

The local admin's development identity works only when Eve exposes its local development capability.
Deployed runtimes have no such capability.
