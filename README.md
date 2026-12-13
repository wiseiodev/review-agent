# Review Agent

Review Agent is an AI code reviewer that your team deploys on its own Vercel account. It checks out each pull request in a sandbox, reads the code around the change, runs the tests, and reports defects with evidence. Your code, your review records, and your model bill stay in your accounts.

It is built on [eve](https://eve.dev), with a Next.js admin.

## What it does

- **Reviews each push.** It posts one check run and one pull request review, with a thread for each finding. Each finding gives the problem, an example that triggers it, the evidence, a fix direction, and the checks that close it.
- **Runs your code.** It installs the repository, runs focused tests, and says whether it reproduced a finding or only read it in the code.
- **Follows its findings.** The next review runs the closing checks of each open finding and resolves the threads of the fixed ones. In a review after one with findings, a new finding must fail a test at the new head that passed at the last one.
- **Learns from misses.** A daily job finds the lines that a review passed and a later `fix(...)` pull request changed. It drafts a lesson for that part of the code, and later reviews get it.
- **Picks the reviewer.** A GPT model reviews by default, and your own routing rules can set the model, the effort, and the cost limit by path. When the commits carry [Entire](https://entire.io) checkpoints that show a GPT agent wrote the change, a Claude model reviews it instead.
- **Reviews local work.** The [AIR CLI](docs/air-cli.md) (`air`) reviews commits or uncommitted changes before you push.
- **Shows its work.** The admin has each review, finding, and cost, and holds the settings for each repository.

A new repository starts with a check that always passes. A person turns on blocking in the admin. When the reviewer itself fails, the check passes, so a broken reviewer never blocks a merge.

## Set it up

Follow [docs/setup.md](docs/setup.md). You need:

- A Vercel team. The setup is tested on the Pro plan.
- A GitHub organization that you own.

Every review costs money: model calls, sandbox time, and a small amount for GitHub tokens and webhooks. The default limit is $10 of model cost for one review. The guide shows how to set a monthly budget for a repository and a spend limit for the project.

## Know the limits

- It works only on Vercel, because it uses Vercel Sandbox, Vercel Connect, and AI Gateway.
- It works only with repositories on github.com.
- It reviews TypeScript, JavaScript, and Rust repositories best. It can read any language, but its runtime setup and its symbol lists cover only these.
- Enrolled repositories run pull request code in a sandbox. The sandbox gets no credential, but it has internet access.
- Two pull requests can have the same head commit, and GitHub keeps one check for it. A later review without findings on one can then pass the check that the other one failed. The findings stay open on their own pull request.
- The monthly budget of a repository counts a review as $0 when AI Gateway never gives its price. The admin shows such a review as not priced. The AI Gateway budget in the setup guide still counts it, except when the team uses its own provider keys.
- In a public repository, any GitHub user can cause model costs, with a pull request or a comment that names the agent. The monthly budget stops new work when the finished reviews reach it, but it does not count the agent's replies in review threads.
- The model IDs are in [agent/lib/models.ts](agent/lib/models.ts). Change them there when a model retires.

## Work on it

```sh
pnpm install
pnpm checks
```

`pnpm checks` runs the format check, the linter, the type check, the tests, and both builds. It needs no account. See [AGENTS.md](AGENTS.md) for the design rules and the local development setup.

## License

[Apache-2.0](LICENSE). The fonts in `app/fonts` have the SIL Open Font License, and each license is next to its file.
