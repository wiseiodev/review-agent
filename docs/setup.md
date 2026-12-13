# Setup

Follow these steps in order. They deploy your own Review Agent and start its first review. You change settings only, no code.

You need:

- A Vercel team where you can create projects. The setup is tested on the Pro plan.
- A GitHub organization that you own. Its members sign in to the admin.
- [Node.js](https://nodejs.org) 24, [pnpm](https://pnpm.io), and the [Vercel CLI](https://vercel.com/docs/cli) (`npm install --global vercel`, then `vercel login`).

## 1. Get the code

Clone this repository, or your own fork of it.

```sh
git clone https://github.com/wiseiodev/review-agent.git
cd review-agent
pnpm install
```

## 2. Create the Vercel project and its database

Replace `your-team` with the slug of your Vercel team in each command.

```sh
vercel link --project review-agent --scope your-team
vercel integration add neon --name review-agent --plan free_v3 -m region=iad1 -m auth=false
```

The second command adds a [Neon](https://neon.tech) Postgres database and sets `DATABASE_URL` and `DATABASE_URL_UNPOOLED`. To use another Postgres, set these two variables yourself. `DATABASE_URL` can use a connection pool. `DATABASE_URL_UNPOOLED` must be a direct connection, because the migrations use it.

The project's **Settings > Domains** page in Vercel shows its address, such as `review-agent-abc.vercel.app`. You need the address in step 4.

## 3. Create the GitHub App

The App's name is also the name that people mention in a comment, such as `@your-review-agent`. It must be unique on GitHub and can have at most 34 characters. Use lowercase letters, digits, and hyphens.

```sh
vercel connect create github --name your-review-agent \
  --triggers --trigger-path /eve/v1/github \
  --trigger-event pull_request \
  --trigger-event issue_comment \
  --trigger-event pull_request_review_comment
```

The command opens your browser. Create the App in your GitHub organization, and install it on the repositories that you want to review. [Vercel Connect](https://vercel.com/docs/connect) keeps the App's private key, so no key is in your settings.

Connect gives the App more permissions than it needs. Reduce them:

1. Open `https://github.com/organizations/<your organization>/settings/apps/<your-review-agent>/permissions`.
2. Under **Repository permissions**, keep **Read and write** for these four only:
   - Checks
   - Contents
   - Issues
   - Pull requests
3. Set **No access** for Actions, Commit statuses, Deployments, Environments, Packages, Pages, and Workflows. Metadata stays **Read-only**.
4. Select **Save changes**.

The sandbox that runs pull request code never gets this access. It uses a separate token during the checkout, which can only read the contents of one repository.

## 4. Create the sign-in app

The admin signs people in with a separate GitHub OAuth app. It reads only whether the person is a member of your organization.

1. Open `https://github.com/organizations/<your organization>/settings/applications/new`.
2. Enter any name and your admin's address as the homepage URL.
3. Set the callback URL to `https://<your address>/auth/callback`.
4. Register the app, and generate a client secret.

Only active members of the organization in `ADMIN_GITHUB_ORG` can sign in. A member sees a repository's reviews only with read access to it on GitHub, and changes its settings only with write access.

## 5. Add the settings

Add each setting to the **Production** environment, in the Vercel project's **Settings > Environment Variables** or with `vercel env add <NAME> production`. A deploy stops and names each required setting that is missing.

| Setting | Required | Value |
| --- | --- | --- |
| `GITHUB_APP_SLUG` | Yes | The GitHub App's name from step 3, such as `your-review-agent`. |
| `ADMIN_GITHUB_ORG` | Yes | The GitHub organization whose members can sign in. |
| `GITHUB_OAUTH_CLIENT_ID` | Yes | The client ID from step 4. |
| `GITHUB_OAUTH_CLIENT_SECRET` | Yes | The client secret from step 4. Mark it as sensitive. |
| `ADMIN_SESSION_SECRET` | Yes | A random value of 32 characters or more. Mark it as sensitive. |
| `DATABASE_URL` | Yes | Step 2 sets it. |
| `DATABASE_URL_UNPOOLED` | Yes | Step 2 sets it. |
| `GITHUB_CONNECTOR` | No | The App's connector in Vercel Connect. The default is `github/` and the value of `GITHUB_APP_SLUG`. |
| `LINEAR_CONNECTOR` | No | A Linear connector. See [Read Linear issues](#read-linear-issues). |

This command makes the session secret without showing it:

```sh
openssl rand -base64 48 | tr -d '\n' | vercel env add ADMIN_SESSION_SECRET production --sensitive
```

## 6. Limit the cost

Do this before the first review. This command stops the model calls of the project at $50 of AI Gateway credits in one month:

```sh
vercel ai-gateway budgets set project review-agent --limit 50
```

Your Vercel team pays for the model calls through [AI Gateway](https://vercel.com/docs/ai-gateway), so the team needs AI Gateway credits or its own provider keys there. A Gateway budget [does not count spend on your own provider keys](https://vercel.com/docs/ai-gateway/observability-and-spend/budgets). With your own keys, use the repository's **Monthly budget** in step 8 and the cost limit of each review. The monthly budget counts the cost of reviews. It does not count the agent's replies in review threads or its lesson drafts. Vercel also bills the sandbox time and the [Connect tokens and webhooks](https://vercel.com/docs/connect/pricing).

## 7. Deploy

```sh
vercel deploy --prod
```

The build applies the database migrations, and then builds the admin and the agent. To deploy on each push to `main`, connect the repository in the Vercel project's **Settings > Git**.

Check that the agent answers with `"ok":true`:

```sh
curl https://<your address>/eve/v1/health
```

Then open your address, and select **Sign in with GitHub**. GitHub asks one time for read access to your organizations. Your organization must have a check mark on that page.

Your production address needs no Vercel login, so GitHub's webhooks and the `air` command reach it. Keep Vercel's deployment protection on its default, which protects the other addresses of the project. To use your own domain, add it to the project, and add its `/auth/callback` URL to the OAuth app.

## 8. Enroll a repository

1. Sign in to the admin, and open **Settings**.
2. Under **Enroll a repository**, enter `owner/name`, and select **Enroll**.
3. Compare the Node version, the package manager, and the commands with the repository's CI. Change each value that differs, and save. Enrollment cannot read a command for one test file from every `test` script, such as `vitest run`. When **Test command for one file** is empty, enter one with `<file>` in place of the path, such as `pnpm exec vitest run <file>`.
4. Set a **Monthly budget** for the repository.

In a public repository, any GitHub user can cause model costs, because the agent does not check who opens a pull request or who names it in a comment. The monthly budget stops new work when the finished reviews reach it, but it does not count replies. To prevent these costs, turn the repository's reviews off.

The agent reviews only enrolled repositories. Open a pull request, push to one, or comment `@your-review-agent` on one to start the first review. The setup is complete when the `Review Agent` check shows a title that starts with `Merge confidence`.

## Change how it reviews

Each of these is optional and is in the admin:

- **Block merges.** Set **Gate mode** to blocking. A finding at the blocking severity or above then fails the check. Then add `Review Agent` as a required check in the repository's ruleset on GitHub.
- **Start fewer reviews.** **Start a review** can wait for the `run-checks` label or for a comment that names the App.
- **Route by path.** On the **Routing** page, a rule sets the model, the reasoning effort, and the cost limit of one review for the paths that it matches. A review takes the first rule that matches. When no rule matches, it stops at $10. To change that limit, add a last rule with the path `**`. Some reviews do not follow that rule:
  - Each earlier rule keeps its own limit. For example, after a `docs/**` rule with a $20 limit, a `**` rule with a $1 limit does not change the limit of a documentation review. In the first place, the `**` rule replaces the model, the effort, and the limit of every other rule.
  - A pull request with 300 or more changed files matches no rule, so its review stops at $10. A review also stops at $10 when the agent cannot read the changed files or the rules.
- **Teach it.** On the **Lessons** page, add what a review must check in one part of the code. Put rules for the whole repository in its `AGENTS.md`, which each review reads.

### Read Linear issues

With a Linear connection, a review reads the issue that a pull request names and checks its "Done when" list. Without one, it uses the pull request's title and body.

1. Create an API key in Linear, under **Settings > API**. A key with read access is enough.
2. Run this command, and paste the key when it asks:

   ```sh
   vercel connect create linear --connection-method api-key --name review-agent
   ```

3. Attach the connector that the command names, such as `vercel connect attach linear/review-agent`.
4. Set `LINEAR_CONNECTOR` to that name, and deploy again.

The agent can use only Linear's read tools, whatever the key allows.

### Review local work

See [AIR CLI](air-cli.md). Each person installs the `air` command and signs in to your admin's address.

## Update it

Pull the new version and deploy it again. The build applies new migrations. An open pull request keeps the version that started its first review until the pull request closes.

## When something fails

| You see | Do this |
| --- | --- |
| The build stops with `This deployment misses settings` | Add the named settings to the Production environment, and deploy again. |
| No check appears on a pull request | Check that the App is installed on the repository and that the repository is enrolled. Then search the Vercel logs for `github.pull_request`. Its `skipped` value names the setting that stopped the review. |
| `The GitHub App cannot reach <repository>` at enrollment | Add the repository to the App's installation on GitHub, and enroll it again. |
| The check says `No review result` | Read the reason in the check. Then comment `@your-review-agent` to start another review. |
| Each model call fails | Check the AI Gateway credits and the project's budget. |
| Sign-in returns to the sign-in page | Check that the callback URL of the OAuth app has the address that you opened. |
