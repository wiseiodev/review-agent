#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { capture, matchesReview } from "./snapshot.mjs";

const ownVersion = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).version;
let noticeShown = false;
const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
function versionNotice(response) {
  const served = response.headers.get("x-air-cli-version");
  if (noticeShown || !served || !/^\d+\.\d+\.\d+$/.test(served)) return;
  if (!newer(served, ownVersion)) return;
  noticeShown = true;
  console.error(
    `A newer AIR CLI (${served}) is available. Update it with: npm install --global ./cli in a current checkout of the review agent.`,
  );
}

const directory = join(homedir(), ".config", "review-agent");
const authPath = join(directory, "auth.json");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let flags = {};
let activeReviewId = null;
function argumentsForCli(strict = true) {
  return parseArgs({
    strict,
    tokens: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      server: { type: "string" },
      "no-browser": { type: "boolean" },
      base: { type: "string" },
      committed: { type: "boolean" },
      staged: { type: "boolean" },
      instructions: { type: "string" },
      issue: { type: "string" },
      json: { type: "boolean" },
      jsonl: { type: "boolean" },
      text: { type: "boolean" },
      agent: { type: "boolean" },
      resume: { type: "string" },
      predecessor: { type: "string" },
      fresh: { type: "boolean" },
      pr: { type: "string" },
      "fail-on": { type: "string" },
    },
  });
}

function reviewInstructions(fallback = "", savedIssue) {
  let text = flags.instructions ?? fallback;
  if (flags.instructions === undefined && savedIssue) {
    const prefix = `Linear issue: ${savedIssue}\n\n`;
    if (text.startsWith(prefix)) text = text.slice(prefix.length);
  }
  const issue = (flags.issue ?? savedIssue)?.toUpperCase();
  if (issue === undefined) return text;
  if (!/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue))
    throw new Error(
      "--issue must be a Linear issue identifier, such as ENG-2035.",
    );
  return `Linear issue: ${issue}\n\n${text}`;
}

function event(type, values) {
  if (flags.jsonl)
    process.stdout.write(`${JSON.stringify({ type, ...values })}\n`);
}

function save(path, value) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}
function serverOrigin(value) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname))
    )
  )
    throw new Error(
      "Use an HTTPS server origin, or loopback HTTP for local development.",
    );
  return url.origin;
}
function serverFor(value) {
  if (!value)
    throw new Error(
      "Name your team's review server: air login --server https://reviews.example.com, or set AIR_SERVER.",
    );
  return serverOrigin(value);
}
// The server of the last sign-in, so a person names it one time.
function savedServer() {
  try {
    return JSON.parse(readFileSync(authPath, "utf8")).server;
  } catch {
    return undefined;
  }
}
function serviceCredentials() {
  const tokenPath = process.env.AIR_TOKEN_FILE;
  const mode = process.env.AIR_AUTH;
  if ([process.env.AIR_TOKEN, tokenPath, mode].filter(Boolean).length > 1)
    throw new Error(
      "Use only one of AIR_TOKEN, AIR_TOKEN_FILE, or AIR_AUTH=brokered.",
    );
  let token = process.env.AIR_TOKEN;
  if (tokenPath) {
    const stat = lstatSync(tokenPath);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.mode & 0o077 ||
      stat.size > 8192
    )
      throw new Error(
        "AIR_TOKEN_FILE must be a private regular file of at most 8192 bytes.",
      );
    token = readFileSync(tokenPath, "utf8").trim();
  }
  if (
    (tokenPath || token) &&
    (!token || !/^[A-Za-z0-9._-]+$/.test(token) || token.length > 8192)
  )
    throw new Error("The AIR service credential is not a valid bearer.");
  if (mode && mode !== "brokered")
    throw new Error(
      "AIR_AUTH must be brokered, or unset for terminal sign-in.",
    );
  return token || mode
    ? {
        server: serverFor(process.env.AIR_SERVER),
        ...(token ? { token } : {}),
      }
    : null;
}
const signIn =
  "AIR sign-in is missing or expired. A coding agent cannot sign in: ask a person to run air login in a terminal. A service caller renews its AIR_TOKEN.";
function credentials() {
  const service = serviceCredentials();
  if (service) return service;
  let stat;
  try {
    stat = lstatSync(authPath);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(signIn);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077)
    throw new Error("AIR credentials must be a private file. Run air login.");
  return JSON.parse(readFileSync(authPath, "utf8"));
}
async function request(path, { body, auth, server } = {}) {
  const config = server ? { server } : (auth ?? credentials());
  const response = await fetch(new URL(`/eve/v1/air${path}`, config.server), {
    method: body === undefined ? "GET" : "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  versionNotice(response);
  if (response.status === 401) throw new Error(signIn);
  if (!response.ok)
    throw new Error(
      `AIR returned HTTP ${response.status}. Check sign-in, repository enrollment, and spending policy.`,
    );
  return response.json();
}
function receiptPath(repo) {
  return join(
    directory,
    `review-${createHash("sha256").update(repo.toLowerCase()).digest("hex")}.json`,
  );
}
function pendingPath(id) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new Error("Use a valid review ID from the original request.");
  return join(directory, `pending-${id.toLowerCase()}.json`);
}
async function submit(id, snapshot, auth) {
  const accepted = await request("/reviews", { body: { id, snapshot }, auth });
  if (accepted.id !== id)
    throw new Error("AIR did not confirm this review request.");
  rmSync(pendingPath(id), { force: true });
  if (accepted.predecessorId && !snapshot.predecessorId)
    console.error(
      `Continuing from your review ${accepted.predecessorId} of this branch. Use --fresh to review without it.`,
    );
  return accepted;
}
function render(row) {
  if (flags.jsonl) {
    event("review.result", row);
    return;
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(row)}\n`);
    return;
  }
  console.log(`AIR ${row.id}: ${row.status}`);
  if (row.result) {
    console.log(
      `\nSnapshot ${row.treeSha}\nMerge confidence: ${row.result.score}/5\n${row.result.overview?.purpose ?? ""}`,
    );
    for (const reason of row.result.scoreReasons)
      console.log(`Reason: ${reason}`);
    for (const change of row.result.overview?.changes ?? [])
      console.log(
        `Change: ${change.behavior}\n${change.verified ?? "Intended only; not verified."}`,
      );
    for (const finding of row.result.findings)
      console.log(
        `\n${finding.severity.toUpperCase()} ${finding.location}\n${finding.defect}\nTrigger: ${finding.trigger}\nImpact: ${finding.failure}\nEvidence: ${finding.evidence}\nFix: ${finding.fix}`,
      );
    console.log(`\n${row.result.summary}`);
    for (const context of row.result.unavailableContext ?? [])
      console.log(
        `Unavailable context: ${context.source ?? context.kind}: ${context.reason}`,
      );
    if (row.generatedFiles?.length)
      console.log(
        `\nNot reviewed (generated):\n${row.generatedFiles.map((path) => `- ${path}`).join("\n")}\n`,
      );
    if (row.baseGeneratedFiles?.length)
      console.log(
        `\nNot reviewed (generated), from the uploaded base:\n${row.baseGeneratedFiles.map((path) => `- ${path}`).join("\n")}\n`,
      );
    for (const command of row.result.commands ?? [])
      console.log(`Check: ${command.command} — exit ${command.exitCode}`);
    for (const item of row.result.doneWhen ?? [])
      console.log(`${item.status}: ${item.item} — ${item.note}`);
    console.log(
      `\nModel: ${row.model ?? "unknown"}; estimated model cost: ${row.costUsd == null ? "unknown" : `$${row.costUsd.toFixed(4)}`}`,
    );
  }
  for (const link of row.links ?? [])
    console.log(
      `PR: https://github.com/${link.repo}/pull/${link.pr} (${link.exact ? "matching snapshot and base" : "related snapshot; does not prove the PR head"}, compared with ${link.headSha.slice(0, 9)})`,
    );
}
async function follow(id, resumed = false) {
  let cancel = false;
  process.once("SIGINT", () => {
    cancel = true;
  });
  let previous = "";
  for (;;) {
    if (cancel) {
      await request(`/reviews/${id}/cancel`, { body: {} });
      event("review.cancel_requested", { id });
      process.stderr.write(
        `Cancellation requested for ${id}. Use air review show ${id} to check the final outcome.\n`,
      );
      process.exitCode = 130;
      return;
    }
    const row = await request(`/reviews/${id}`);
    if (resumed && row.predecessorId)
      console.error(`Continuing from review ${row.predecessorId}.`);
    resumed = false;
    if (row.status !== previous) {
      event("review.status", { id, status: row.status });
      process.stderr.write(`AIR ${id}: ${row.status}\n`);
      previous = row.status;
    }
    if (!["queued", "running", "cancelling"].includes(row.status)) {
      render(row);
      process.exitCode = row.status === "completed" && row.result ? 0 : 2;
      const ranks = { low: 1, medium: 2, high: 3 };
      if (
        process.exitCode === 0 &&
        flags["fail-on"] &&
        row.result.findings.some(
          (f) => ranks[f.severity] >= ranks[flags["fail-on"]],
        )
      )
        process.exitCode = 1;
      return;
    }
    await delay(2000);
  }
}
async function main() {
  let parsed;
  try {
    parsed = argumentsForCli();
  } catch (error) {
    flags.jsonl = argumentsForCli(false).tokens.some(
      (token) =>
        token.kind === "option" &&
        token.name === "jsonl" &&
        token.value === undefined,
    );
    throw error;
  }
  flags = parsed.values;
  const [command, action, id] = parsed.positionals;
  activeReviewId = flags.resume ?? id ?? null;
  if (flags.help || !command) {
    console.log(
      "AIR — the Review Agent's CLI\n\nair login --server https://reviews.example.com\nair whoami | logout\nair review [--base REF] [--committed | --staged] [--instructions TEXT]\n           [--json | --jsonl | --agent | --text] [--fail-on high|medium]\n           [--issue IDENTIFIER] [--predecessor ID | --fresh]\nair review --resume ID\nair review show ID\nair review status\nair review link ID --pr NUMBER\n\nReviews run in AIR’s sandbox. No push, PR, or CI dispatch occurs.\nService auth: AIR_TOKEN=<workload token>, AIR_TOKEN_FILE=<private rotating file>,\n             or AIR_AUTH=brokered behind a firewall.\nAIR_SERVER names the review server. air login keeps the server of the last sign-in. Service auth never changes terminal sign-in.\nExit codes: 0 completed, 1 --fail-on threshold reached, 2 incomplete/error,\n3 running, 4 no matching current snapshot, 130 interrupted.",
    );
    return;
  }
  if (flags.server && command !== "login")
    throw new Error(
      "--server is allowed only during login. Credentials stay bound to that server.",
    );
  if (flags.jsonl && (flags.json || flags.agent || flags.text))
    throw new Error(
      "Use --jsonl by itself, not with --json, --agent, or --text.",
    );
  if (
    flags.issue !== undefined &&
    (command !== "review" || flags.resume || (action && action !== "status"))
  )
    throw new Error(
      "--issue applies only to a new review or review status. Resume preserves the original intent.",
    );
  if (flags.issue !== undefined) reviewInstructions();
  if (flags["fail-on"] && !["high", "medium"].includes(flags["fail-on"]))
    throw new Error("--fail-on must be high or medium.");
  if (flags.staged && flags.committed)
    throw new Error("--staged and --committed cannot be combined.");
  if (flags.fresh && flags.predecessor)
    throw new Error("--fresh and --predecessor cannot be combined.");
  if (command === "login") {
    if (serviceCredentials())
      throw new Error(
        "Unset AIR_TOKEN, AIR_TOKEN_FILE, and AIR_AUTH before terminal sign-in.",
      );
    const server = serverFor(
      flags.server ?? process.env.AIR_SERVER ?? savedServer(),
    );
    const challenge = await request("/login", { server, body: {} });
    const browserUrl = `${server}/auth/cli?device=${encodeURIComponent(challenge.id)}`;
    console.error(
      `Approve AIR CLI sign-in at:\n${browserUrl}\nSign in if required, then return to this URL.`,
    );
    if (process.platform === "darwin" && !flags["no-browser"])
      execFile("open", [browserUrl], () => {});
    for (let attempt = 0; attempt < 300; attempt++) {
      await delay(2000);
      const result = await request(`/login/${challenge.id}`, {
        server,
        body: { secret: challenge.secret },
      });
      if (result.status === "expired")
        throw new Error("Sign-in expired. Run air login again.");
      if (result.status === "approved") {
        save(authPath, { server, token: result.token });
        console.log(`Signed in as ${result.login} at ${server}.`);
        return;
      }
    }
    throw new Error("Sign-in expired. Run air login again.");
  }
  if (command === "whoami") {
    console.log(JSON.stringify(await request("/whoami")));
    return;
  }
  if (command === "logout") {
    if (serviceCredentials())
      throw new Error(
        "Service identity is managed by its provider and repository grant. Terminal credentials were not changed.",
      );
    await request("/logout", { body: {} });
    rmSync(authPath);
    console.log("Signed out.");
    return;
  }
  if (command !== "review") throw new Error("Unknown command. Use air --help.");
  if (flags.resume) {
    const path = pendingPath(flags.resume);
    let pending;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077)
        throw new Error("The saved review snapshot must be a private file.");
      pending = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (pending) {
      const auth = credentials();
      if (auth.server !== pending.server)
        throw new Error(
          "Sign in to the original server before resuming this request.",
        );
      await submit(flags.resume, pending.snapshot, auth);
    }
    // A request that AIR already accepted sends nothing, so the status names
    // the review that it continues.
    await follow(flags.resume, !pending);
    return;
  }
  if (action === "show" && id) {
    render(await request(`/reviews/${id}`));
    return;
  }
  if (action === "link" && id && /^\d+$/.test(flags.pr ?? "")) {
    render(
      await request(`/reviews/${id}/link`, { body: { pr: Number(flags.pr) } }),
    );
    return;
  }
  if (action && action !== "status")
    throw new Error("Unknown review command. Use air --help.");
  let snapshot;
  if (action === "status") {
    const { execFileSync } = await import("node:child_process");
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
    }).trim();
    const { repository } = await import("./snapshot.mjs");
    const path = receiptPath(repository(remote));
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      if (flags.json || flags.jsonl)
        render({ status: "missing", matchesCurrentSnapshot: false });
      else console.log("No saved CLI review for this repository.");
      process.exitCode = 4;
      return;
    }
    const row = await request(`/reviews/${receipt.id}`);
    try {
      snapshot = capture({
        base: flags.base ?? receipt.base,
        mode: flags.staged
          ? "staged"
          : flags.committed
            ? "committed"
            : row.mode,
        instructions: reviewInstructions(row.instructions, receipt.issue),
      });
    } catch {
      snapshot = null;
    }
    const matches = matchesReview(snapshot, row);
    render({ ...row, matchesCurrentSnapshot: matches });
    if (!matches) {
      console.error("The current snapshot differs from this review.");
      process.exitCode = 4;
    } else
      process.exitCode =
        row.status === "completed"
          ? 0
          : ["running", "queued", "cancelling"].includes(row.status)
            ? 3
            : 2;
    return;
  }
  snapshot = capture({
    base: flags.base,
    mode: flags.staged ? "staged" : flags.committed ? "committed" : "working",
    instructions: reviewInstructions(),
  });
  if (flags.predecessor) snapshot.predecessorId = flags.predecessor;
  if (flags.fresh) snapshot.fresh = true;
  console.error(
    `Reviewing ${snapshot.files.length} changed paths in ${snapshot.repo}, base ${snapshot.baseSha}, snapshot ${snapshot.treeSha}.`,
  );
  const requestId = randomUUID();
  const auth = credentials();
  save(pendingPath(requestId), { server: auth.server, snapshot });
  activeReviewId = requestId;
  save(receiptPath(snapshot.repo), {
    id: requestId,
    base: flags.base,
    issue: flags.issue?.toUpperCase(),
  });
  event("review.requested", {
    id: requestId,
    repo: snapshot.repo,
    mode: snapshot.mode,
    baseSha: snapshot.baseSha,
    treeSha: snapshot.treeSha,
  });
  console.error(`Resume this review with: air review --resume ${requestId}`);
  const accepted = await submit(requestId, snapshot, auth);
  await follow(accepted.id);
}
main().catch((error) => {
  event("review.error", { id: activeReviewId, error: error.message });
  console.error(
    `${error.message}\nUse air --help for commands. A failed request is not a clean review.`,
  );
  process.exitCode = 2;
});
