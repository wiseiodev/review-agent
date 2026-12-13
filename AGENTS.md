# Review Agent

An eve agent that reviews pull requests in a Vercel Sandbox, with a Next.js admin. Both deploy as one Vercel project. These are the rules for people and coding agents that change this repository. [README.md](README.md) says what the product does, and [docs/setup.md](docs/setup.md) says how to deploy it.

Before you write code that uses an eve API, read the guide for it in `node_modules/eve/docs/`. eve's APIs change between versions, and that folder matches the installed one.

## Layout

| Path | What it holds |
| --- | --- |
| `agent/agent.ts` | The model, its route for each turn, and the agent's limits. |
| `agent/instructions.md` | The review procedure that the model follows. |
| `agent/instructions/` | The context that each turn adds: the earlier reviews of a PR, or a local snapshot. |
| `agent/tools/` | `checkout_pr`, `checkout_snapshot`, `related`, `start_checks`, `submit_review`, and `resolve_thread`. |
| `agent/channels/github.ts` | The GitHub webhook: which event starts a review, and what posts. |
| `agent/channels/cli.ts` | The routes of the AIR CLI. |
| `agent/hooks/` | Records, cost limits, logs, and the stop of the sandbox. |
| `agent/lib/` | The logic, without eve where possible, so the tests can run it. |
| `agent/schedules/memory.ts` | The daily job that finds missed defects and drafts lessons. |
| `app/` | The admin. |
| `cli/` | The `air` command. |
| `drizzle/` | The migrations of `agent/lib/db/schema.ts`. |

## Work on it

- `pnpm checks` is the full gate. It needs no account. The pre-push hook runs it.
- `pnpm test`, `pnpm typecheck`, and `pnpm lint` run one part.
- After a schema change, run `pnpm db:generate`, and commit the new file in `drizzle/`. Never edit a migration that `main` has.
- A commit message follows [Conventional Commits](https://www.conventionalcommits.org). The `commit-msg` hook checks it.
- `cli/package.json` needs a higher version when `cli/air.mjs` or `cli/snapshot.mjs` changes. A test fails until you record the new version and hash.

To run the admin or the agent locally, link a Vercel project first (steps 1 to 5 of the setup guide). Add the settings to the Development environment too, and use a separate database for it, because local work writes to the database that `DATABASE_URL` names. Then:

```sh
pnpm env:dev     # Pulls the Development settings into .env.local
pnpm db:migrate
pnpm dev:admin   # The admin, at http://localhost:2002
pnpm dev         # The agent, at http://localhost:2001
```

`next dev` signs in as `local-dev` without GitHub. A deployment never does.

`pnpm eval` calls live models and costs money. `planted-defect` writes a small made-up change to the repository that `EVAL_REPOSITORY` names, as commits without a branch, and checks that a review finds its defect. The GitHub App needs write access to that repository's contents.

## Security rules

Pull request code runs in the sandbox. Treat everything in it as hostile.

- No credential enters the sandbox: no token, key, or database URL. The sandbox's firewall adds a GitHub token to a request from outside the sandbox.
- A token in the firewall can only read the contents of one repository (`sandboxToken`). `installationToken` can write, so only a call that the server makes uses it.
- The firewall holds the token only during a checkout. Each checkout resets the firewall after its last fetch.
- An install runs the lifecycle scripts of the pull request. So it starts after the checkout's last step, and a checkout stops the sandbox's VM first when an install ran in it. The longer timeout of that VM is the mark (`INSTALL_MARK_MS`), so no other code changes the timeout of a VM.
- `checkout_pr` takes the repository, the pull request number, and both SHAs from the verified webhook, never from the model or a comment.
- Each GitHub call uses a token of the repository that it targets. A token request that names no repository throws.
- The agent reviews only a repository with a `repo_settings` row. Enrollment checks that the App's installation lists the repository and that the person has write access to it. A public repository is readable without an installation, so a successful read proves nothing.
- The admin checks the session and the person's GitHub access in each page and each action. A form can be forged, so an action never trusts the page that sent it.
- A log line holds IDs, counts, and outcomes. It never holds message text, code, or credentials.

## Behavior rules

**What the agent posts.** On a pull request, the agent posts its check run, one review with the finding threads, and answers in those threads. It resolves only threads that it opened. It never approves, labels, or merges.

**The check.**

- Only a finished review in blocking mode, with an open finding at the blocking severity or above, fails the check. Each other end passes, so a broken reviewer never blocks a merge.
- GitHub reads the newest check run of a commit. So each path that concludes a review also concludes a newer run that no review owns.
- Two pull requests can share a head commit. GitHub keeps one check for it.

**Locks.** Webhook deliveries, hooks, and the admin write the same check.

- A decision that writes a check run reads its inputs under the lock that its write holds, on the lock's connection. A read before the lock is only an early exit.
- A path that needs more than one lock takes them in this order: the pull request's send lock, the head commit's lock, the pull request's result lock.

**Reviews and sessions.**

- A pull request keeps one eve session, and each review starts from fresh context. Before each review, the channel compacts the session with a strategy that drops the history (`agent/lib/fresh-context.ts`). eve's `clear()` is not a substitute, because it cancels a running review.
- The earlier reviews come from the database, not from the session.
- A hook that throws ends the turn in eve. So a failed database write in a hook is logged, and the review goes on.
- A review after one with findings is a fix review. It can add a new finding only with a test that passes at the last reviewed head and fails at the new one. `submit_review` runs that test itself.
- A dismissed finding stays dismissed for each repeat of the defect. Only a review that explicitly verified a fix marks a finding as fixed.

**Cost.**

- A review's cost limit stops it before its next model call. eve's own session limits are off, because a pull request keeps one session for all its reviews.
- The monthly budget of a repository stops new reviews only.

**Tool schemas.** No tool schema declares a string `maxLength` above 10,000. Amazon Bedrock refuses a GPT call with a longer one, and the Gateway tries Bedrock first. A test checks each tool.

**Writing.** The reports, the admin, and the documents use short sentences and plain words. A finding explains each technical term that a product engineer outside that part of the code would not know.

## Settings

`agent/lib/config.ts` reads the values that name a deployment, and `scripts/check-settings.ts` stops a deploy that misses a required one. When you add a setting, add it to the table in `docs/setup.md`. Never write the name of a company, a repository, or a person in the code. Tests use the made-up organization `acme`.

## Logs

Each log line is one JSON object with an `event` name. Search the Vercel logs for a session ID or a pull request to find each line about it. These answer the common questions:

| Event | What it tells |
| --- | --- |
| `github.pull_request`, `github.comment` | Whether an event started a review, and the setting that stopped it. |
| `review.routed` | The model, the effort, and the cost limit of a review. |
| `turn.ended` | The outcome, the model calls, and the tokens of a turn. |
| `review.unrecorded` | A record that a hook could not write. |
| `model.refused`, `model.runaway` | A model call that the agent stopped or sent to another model. |
| `sandbox.stop_failed` | A sandbox that runs until its timeout. |

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
