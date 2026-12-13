"use server";

import { and, eq, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb, type Transaction } from "../../agent/lib/db/client";
import { dismissFindings } from "../../agent/lib/db/reviews";
import {
  auditEvents,
  DEFAULT_INSTALL_COMMAND,
  DEFAULT_RUST_TOOLCHAIN,
  findings,
  GATE_MODES,
  GPT_ROUTES,
  LESSON_KINDS,
  lessons,
  NODE_VERSION,
  PACKAGE_MANAGER,
  REASONING_EFFORTS,
  RULE_MATCHES,
  RUST_TOOLCHAIN,
  repoSettings,
  routeRules,
  SEVERITIES,
  TRIGGER_POLICIES,
} from "../../agent/lib/db/schema";
import {
  GitHubReadError,
  githubRead,
  installedRepo,
} from "../../agent/lib/github";
import { isModelId } from "../../agent/lib/models";
import { updateChecks, updateOpenChecks } from "../../agent/lib/publish";
import { readGate } from "../../agent/lib/settings";
import { accessTo } from "./access";
import { NOT_STARTED, startReviews } from "./open-reviews";

import { requireUser } from "./user";

type Values = Record<string, unknown>;

// Each action ends on its page with a notice or an error in the URL, so the
// forms work without client JavaScript.
function back(path: string, key: "notice" | "error", message: string): never {
  const url = new URL(path, "http://admin");
  url.searchParams.set(key, message);
  redirect(`${url.pathname}${url.search}`);
}

function parse<T extends z.ZodType>(
  schema: T,
  form: FormData,
  path: string,
): z.infer<T> {
  const result = schema.safeParse(Object.fromEntries(form));
  if (!result.success) back(path, "error", result.error.issues[0].message);
  return result.data;
}

// The audit record keeps only the fields that changed.
function changed(before: Values, after: Values) {
  const keys = Object.keys(after).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  );
  const pick = (values: Values) =>
    Object.fromEntries(keys.map((k) => [k, values[k] ?? null]));
  return { keys, before: pick(before), after: pick(after) };
}

/**
 * The signed-in login when GitHub gives it write access to the repository.
 * Otherwise the action ends on its page with the reason. Each action checks the
 * repository that it changes, so a form cannot change a repository that its
 * page does not show. The reason names the repository as `name`, so a
 * repository that the form did not name stays unnamed.
 */
async function requireWrite(
  repo: string,
  page: string,
  name = repo,
): Promise<string> {
  const login = await requireUser();
  const access = await accessTo(login, repo).catch(() => undefined);
  if (access === undefined) {
    back(page, "error", `Could not read your access to ${name}. Try again.`);
  }
  if (access !== "write") {
    back(
      page,
      "error",
      `You need write access to ${name} on GitHub to change it here.`,
    );
  }
  return login;
}

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v));

const settingsForm = z.object({
  repo: z.string().min(1),
  cliServiceProjects: z
    .string()
    .optional()
    .default("")
    .transform((value) => [
      ...new Set(value.trim().split(/\s+/).filter(Boolean)),
    ])
    .refine(
      (projects) =>
        projects.length <= 20 &&
        projects.every((project) => /^prj_[A-Za-z0-9]{16,64}$/.test(project)),
      "Enter at most 20 Vercel project IDs, separated by spaces.",
    ),
  enabled: z
    .literal("on")
    .optional()
    .transform((v) => v === "on"),
  triggerPolicy: z.enum(TRIGGER_POLICIES),
  gateMode: z.enum(GATE_MODES),
  blockSeverity: z.enum(SEVERITIES),
  monthlyBudgetUsd: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : Number(v)))
    .refine(
      (v) => v === null || (Number.isFinite(v) && v >= 0 && v < 1e8),
      "Enter a monthly budget of $0 or more, or leave it empty for no budget.",
    ),
  gptRoute: z.enum(GPT_ROUTES),
  sandboxVcpus: z.coerce.number().pipe(z.literal([2, 4, 8])),
  prReviewLimit: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : Number(v)))
    .refine(
      (v) => v === null || (Number.isInteger(v) && v >= 1 && v <= 100),
      "Enter a review limit from 1 to 100, or leave it empty for no limit.",
    ),
  findingThreadLimit: z
    .string()
    .trim()
    .transform((v) => (v === "" ? Number.NaN : Number(v)))
    .refine(
      (v) => Number.isInteger(v) && v >= 0 && v <= 50,
      "Enter a thread limit from 0 to 50.",
    ),
  nodeVersion: z
    .string()
    .trim()
    .regex(NODE_VERSION, "Enter an exact Node version, such as 24.22.1."),
  packageManager: z
    .string()
    .trim()
    .regex(
      PACKAGE_MANAGER,
      "Enter pnpm or npm with an exact version, such as pnpm@11.18.0.",
    ),
  rustToolchain: optional(40).refine(
    (v) => v === null || RUST_TOOLCHAIN.test(v),
    "Enter an exact Rust toolchain, such as 1.99.1 or nightly-2026-11-01, or leave it empty for no Rust.",
  ),
  installCommand: z
    .string()
    .trim()
    .min(1, "Enter the command that installs the dependencies.")
    .max(200),
  testCommand: optional(200),
});

export async function saveSettings(form: FormData) {
  const { repo, ...values } = parse(settingsForm, form, "/settings");
  const actor = await requireWrite(repo, "/settings");
  const keys = await getDb().transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(repoSettings)
      .where(eq(repoSettings.repo, repo))
      .for("update");
    if (!before) return null;
    const diff = changed(before, values);
    if (diff.keys.length === 0) return [];
    await tx
      .update(repoSettings)
      .set(values)
      .where(eq(repoSettings.repo, repo));
    await tx.insert(auditEvents).values({
      actor,
      action: "settings.update",
      target: repo,
      before: diff.before,
      after: diff.after,
    });
    return diff.keys;
  });
  if (keys === null) back("/settings", "error", `${repo} has no settings.`);
  if (keys.length === 0) {
    back("/settings", "notice", `${repo} had no changes to save.`);
  }
  // A gate change concludes each open PR's check again, so turning the gate
  // off unblocks a PR without a new review.
  const checks = ["enabled", "gateMode", "blockSeverity"].some((k) =>
    keys.includes(k),
  )
    ? await checksUpdated(() => updateOpenChecks(repo))
    : "";
  back(
    "/settings",
    "notice",
    `Saved ${repo}. The next review uses these settings.${checks}`,
  );
}

const enrollForm = z.object({
  repo: z
    .string()
    .trim()
    .regex(
      /^[\w.-]+\/[\w.-]+$/,
      "Enter the repository as owner/name, such as acme/web.",
    ),
});

// A glob that names test files, such as tests/**/*.test.ts.
const TEST_GLOB =
  /^(?=.*(?:test|spec)).*\*[^/]*\.(?:[cm]?[jt]sx?|\{[\w,]+\})$/i;

// The words of a test script before its first option or glob: one runner,
// after a package manager's exec when it has one. `run` counts only for Vitest,
// because another runner reads it as a selection of tests.
const TEST_RUNNER =
  /^(?:(?:npx|pnpm(?: exec)?|npm exec) )?(?:vitest run|[^\s=]+)$/;

// The only options that a test script can have. Any other option can
// take a value or change which tests run, such as `--exclude` and `--changed`.
// A Node config file can filter tests by name, and a SEA config builds an
// executable instead of running tests, so their options do not count.
const TEST_OPTION =
  /^--(?:test$|experimental-(?!(?:default-)?config-file|sea-config))/;

// The TEST_OPTIONs that take the next word as their value, from Node's CLI
// docs for versions 18 to 24.
const TEST_OPTION_WITH_VALUE =
  /^--experimental-(?:default-type|loader|policy|specifier-resolution|test-isolation)$/;

// The commands that a review's shell finds. It runs the saved command
// directly, so node_modules/.bin is not on its path as in a package script.
const ON_PATH = /^(?:node|npx|npm|pnpm)$/;

/**
 * The command that runs one test file, from a `test` script that holds only
 * its runner, TEST_OPTIONs, and one test-file glob. Any other script gives
 * null, such as a chain of commands, whose glob can name built files instead
 * of the file that the review runs. A word with a quote left in it is part of
 * a quoted argument with a space, which the split would change.
 */
function oneFileCommand(
  script: unknown,
  packageManager: string | undefined,
): string | null {
  if (typeof script !== "string" || /[;&|<>`$()\\\n]/.test(script)) return null;
  const raw = script.trim().split(/\s+/);
  const words = raw.map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
  if (words.some((word) => /['"]/.test(word))) return null;
  const end = words.findIndex((w) => w.startsWith("-") || TEST_GLOB.test(w));
  if (end < 1 || !TEST_RUNNER.test(words.slice(0, end).join(" "))) return null;
  // Node reads `_` in an option's name as `-`.
  const rest = words
    .slice(end)
    .map((w) => (w.startsWith("--") ? w.replaceAll("_", "-") : w));
  const selected = rest.filter(
    (w, i) => !TEST_OPTION.test(w) && !TEST_OPTION_WITH_VALUE.test(rest[i - 1]),
  );
  if (selected.length !== 1 || !TEST_GLOB.test(selected[0])) return null;
  raw[words.indexOf(selected[0])] = "<file>";
  if (ON_PATH.test(words[0])) return raw.join(" ");
  // A missing packageManager keeps the default, which is pnpm.
  const exec = packageManager?.startsWith("npm@") ? "npm exec --" : "pnpm exec";
  return `${exec} ${raw.join(" ")}`;
}

function parsePackageJson(text: string | null) {
  try {
    return JSON.parse(text ?? "null") as {
      packageManager?: unknown;
      scripts?: { test?: unknown };
    } | null;
  } catch {
    return null;
  }
}

// The default branch's files, or null for each that GitHub says it does not
// have. Any other failed read throws, so an outage cannot make a Rust
// repository look like a Node one or drop its Cargo.lock.
const defaultBranchFiles = (repo: string, paths: string[]) =>
  Promise.all(
    paths.map((path) =>
      githubRead(
        `/repos/${repo}/contents/${path}`,
        "application/vnd.github.raw+json",
      )
        .then((file) => file.text())
        .catch((error: unknown) => {
          if (error instanceof GitHubReadError && error.status === 404) {
            return null;
          }
          throw error;
        }),
    ),
  );

// The channel of a toolchain file. rustup reads `rust-toolchain` before
// `rust-toolchain.toml`, and the older file can hold only the channel.
function toolchainChannel(legacy: string | null, toml: string | null) {
  const text = legacy ?? toml;
  return (
    /^\s*channel\s*=\s*["']([^"'\n]+)["']/m.exec(text ?? "")?.[1] ??
    legacy?.trim()
  );
}

const PROFILE_SOURCES = {
  nodeVersion: "the Node version (.nvmrc)",
  packageManager: "the package manager (packageManager in package.json)",
  testCommand: "the test command (the test script in package.json)",
};

/**
 * The profile values that the repository's default branch gives, and the source
 * of each value that it could not read. The Contents API reads the default
 * branch when the path names no ref, so PR code cannot set a profile. A value
 * that is missing or that the Settings form refuses is undefined, so the row
 * keeps the column's default. A root Cargo.toml makes it a Rust repository: the
 * Rust toolchain takes the default instead, and the install and test commands
 * run cargo.
 */
async function defaultBranchProfile(repo: string) {
  const [nvmrc, packageJson, cargoToml] = await defaultBranchFiles(repo, [
    ".nvmrc",
    "package.json",
    "Cargo.toml",
  ]);
  const pkg = parsePackageJson(packageJson);
  const { shape } = settingsForm;
  const packageManager = shape.packageManager.safeParse(
    pkg?.packageManager,
  ).data;
  const node = {
    nodeVersion: shape.nodeVersion.safeParse(nvmrc?.trim().replace(/^v/, ""))
      .data,
    packageManager,
    testCommand: shape.testCommand.safeParse(
      oneFileCommand(pkg?.scripts?.test, packageManager),
    ).data,
  };
  const unread = (profile: typeof node) =>
    (Object.keys(PROFILE_SOURCES) as (keyof typeof node)[])
      .filter((key) => profile[key] === undefined)
      .map((key) => PROFILE_SOURCES[key]);
  if (cargoToml === null) return { profile: node, unread: unread(node) };
  const [cargoLock, toolchainToml, toolchainLegacy] = await defaultBranchFiles(
    repo,
    ["Cargo.lock", "rust-toolchain.toml", "rust-toolchain"],
  );
  // --locked refuses to run without a Cargo.lock.
  const locked = cargoLock === null ? "" : " --locked";
  const rustToolchain =
    shape.rustToolchain.safeParse(
      toolchainChannel(toolchainLegacy, toolchainToml),
    ).data ?? undefined;
  // The Node packages install first when package.json names a package manager
  // or gives the test command, which needs them. Without a package manager,
  // the profile's default, pnpm, installs them, as in a Node repository.
  const nodeInstall =
    !packageManager && !node.testCommand
      ? ""
      : packageManager?.startsWith("npm@")
        ? "npm ci && "
        : `${DEFAULT_INSTALL_COMMAND} && `;
  const profile = {
    ...node,
    rustToolchain: rustToolchain ?? DEFAULT_RUST_TOOLCHAIN,
    installCommand: `${nodeInstall}cargo fetch${locked}`,
    testCommand: node.testCommand ?? `cargo test${locked} <filter>`,
  };
  return {
    profile,
    unread: [
      ...unread(profile),
      ...(rustToolchain ? [] : ["the Rust toolchain (rust-toolchain.toml)"]),
    ],
  };
}

/**
 * Enrolls a repository for review. Only when the GitHub App's
 * installation can reach the repository does it add the settings row, so
 * reviews start on the repository's next PR event. The row takes the profile
 * values that the default branch gives, and the default settings for the rest.
 * The row takes GitHub's name for the repository, as the webhooks give it.
 */
export async function enrollRepo(form: FormData) {
  await requireUser();
  const { repo: name } = parse(enrollForm, form, "/settings");
  const repo = await installedRepo(name).catch(() => undefined);
  if (repo === undefined) {
    back(
      "/settings",
      "error",
      "Could not read the GitHub App's repositories. Try again.",
    );
  }
  if (repo === null) {
    back(
      "/settings",
      "error",
      `The GitHub App cannot reach ${name}. Add the repository to the app's installation on GitHub, then enroll it again.`,
    );
  }
  const actor = await requireWrite(repo, "/settings");
  const read = await defaultBranchProfile(repo).catch(() => undefined);
  if (read === undefined) {
    back(
      "/settings",
      "error",
      `Could not read the default branch of ${repo}. Try again.`,
    );
  }
  const { profile, unread } = read;
  const added = await getDb().transaction(async (tx) => {
    const [row] = await tx
      .insert(repoSettings)
      .values({ repo, ...profile })
      .onConflictDoNothing()
      .returning();
    if (!row) return false;
    await tx.insert(auditEvents).values({
      actor,
      action: "settings.enroll",
      target: repo,
      after: row,
    });
    return true;
  });
  if (!added) back("/settings", "notice", `${repo} is already enrolled.`);
  back(
    "/settings",
    "notice",
    `Enrolled ${repo}. Its next PR event starts a review with these settings.${
      unread.length > 0
        ? ` The default branch did not give ${unread.join(", ")}, so ${unread.length === 1 ? "it keeps" : "each keeps"} its default.`
        : ""
    }`,
  );
}

const openReviewsForm = z.object({ repo: z.string().min(1) });

/**
 * Starts one review of each open PR of an enrolled repository whose head has no
 * review. The repository's settings can stop it. The action posts no PR
 * comment, and the audit event records who started how many reviews.
 */
export async function startOpenReviews(form: FormData) {
  const { repo } = parse(openReviewsForm, form, "/settings");
  const actor = await requireWrite(repo, "/settings");
  const gate = await readGate(repo).catch(() => undefined);
  if (gate === undefined) {
    back("/settings", "error", `Could not read the settings of ${repo}.`);
  }
  if (gate === null) back("/settings", "error", `${repo} has no settings.`);
  if (gate.skip) back("/settings", "error", NOT_STARTED[gate.skip]);
  const request = await headers();
  const origin = `${request.get("x-forwarded-proto") ?? "https"}://${request.get("host")}`;
  const result = await startReviews(repo, actor, origin).catch(() => null);
  if (!result) {
    back(
      "/settings",
      "error",
      `Could not start the reviews of ${repo}. Try again.`,
    );
  }
  const { started, failed } = result;
  if (started.length > 0) {
    await getDb()
      .insert(auditEvents)
      .values({
        actor,
        action: "reviews.start_open",
        target: repo,
        after: { started: started.length, pullRequests: started },
      });
  }
  const reviews = (n: number) => `${n} ${n === 1 ? "review" : "reviews"}`;
  const unstarted =
    failed > 0
      ? ` Could not start ${reviews(failed)}. Use the action again to retry.`
      : "";
  if (started.length === 0 && failed > 0) {
    back("/settings", "error", unstarted.trim());
  }
  back(
    "/settings",
    "notice",
    started.length > 0
      ? `Started ${reviews(started.length)} of open PRs of ${repo}. Each one appears on the Reviews page when it checks out its head.${unstarted}`
      : `No open PR of ${repo} needs a review.`,
  );
}

// Moves one active row of the repository above or below its neighbor: a rule
// among the repository's rules, a lesson among its area's lessons. A row of
// another repository moves nothing. The rows keep their positions as a set,
// so rows outside that list keep their order. A position that the table
// repeats numbers the list 1, 2, 3 instead. Returns the list's labels before
// and after.
async function reorder(
  tx: Transaction,
  table: typeof routeRules | typeof lessons,
  repo: string,
  id: string,
  direction: "up" | "down",
) {
  const rules = table === routeRules;
  const { rows } = await tx.execute<{
    id: string;
    label: string;
    position: number;
  }>(sql`
    select id, ${rules ? routeRules.name : lessons.guard} as label, position
    from ${table}
    where repo = ${repo}
      ${rules ? sql`` : sql`and area = (select area from lessons where id = ${id} and repo = ${repo})`}
      and retired_at is null
    order by position, id
    for update`);
  const at = rows.findIndex((r) => r.id === id);
  const to = direction === "up" ? at - 1 : at + 1;
  if (at < 0 || to < 0 || to >= rows.length) return null;
  const order = [...rows];
  [order[at], order[to]] = [order[to], order[at]];
  const positions = rows.map((r) => r.position);
  const unique = new Set(positions).size === positions.length;
  for (const [i, row] of order.entries()) {
    const position = unique ? positions[i] : i + 1;
    if (position === row.position) continue;
    await tx.execute(
      sql`update ${table} set position = ${position} where id = ${row.id}`,
    );
  }
  const labels = (list: typeof rows) => list.map((r) => r.label.slice(0, 80));
  return { before: { order: labels(rows) }, after: { order: labels(order) } };
}

const moveForm = z.object({
  id: z.uuid(),
  repo: z.string().min(1),
  direction: z.enum(["up", "down"]),
});

const retireForm = z.object({
  id: z.uuid(),
  repo: z.string().min(1),
  retire: z.enum(["retire", "restore"]),
});

// A textarea with one path glob on each line.
const globs = z
  .string()
  .transform((v) =>
    v
      .split("\n")
      .map((p) => p.trim())
      .filter(Boolean),
  )
  .refine(
    (paths) => paths.length > 0 && paths.length <= 50,
    "List one to 50 path globs, one on each line.",
  );

const ruleForm = z.object({
  id: z.union([z.literal("new"), z.uuid()]),
  repo: z.string().min(1),
  name: z.string().trim().min(1, "Give the rule a name.").max(100),
  paths: globs,
  match: z.enum(RULE_MATCHES),
  modelOverride: optional(100).refine(
    (v) => v === null || isModelId(v),
    "Choose a model from the list.",
  ),
  reasoning: z.enum(REASONING_EFFORTS),
  costLimitUsd: z.coerce
    .number()
    .positive("Enter a cost limit above $0.")
    .max(999_999, "Enter a cost limit below $1,000,000."),
});

const routingPage = (repo: string) =>
  `/routing?repo=${encodeURIComponent(repo)}`;

export async function saveRule(form: FormData) {
  const page = routingPage(String(form.get("repo") ?? ""));
  const { id, repo, ...values } = parse(ruleForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    if (id === "new") {
      const [{ next }] = await tx
        .select({
          next: sql<number>`coalesce(max(${routeRules.position}), 0) + 1`,
        })
        .from(routeRules)
        .where(eq(routeRules.repo, repo));
      await tx.insert(routeRules).values({ repo, position: next, ...values });
      await tx.insert(auditEvents).values({
        actor,
        action: "route_rule.create",
        target: `${repo}: ${values.name}`,
        after: values,
      });
      return;
    }
    const [before] = await tx
      .select()
      .from(routeRules)
      .where(and(eq(routeRules.id, id), eq(routeRules.repo, repo)))
      .for("update");
    if (!before) back(page, "error", "That rule no longer exists.");
    const diff = changed(before, values);
    if (diff.keys.length === 0) return;
    await tx.update(routeRules).set(values).where(eq(routeRules.id, id));
    await tx.insert(auditEvents).values({
      actor,
      action: "route_rule.update",
      target: `${repo}: ${before.name}`,
      before: diff.before,
      after: diff.after,
    });
  });
  back(page, "notice", `Saved the rule ${values.name}.`);
}

export async function moveRule(form: FormData) {
  const page = routingPage(String(form.get("repo") ?? ""));
  const { id, repo, direction } = parse(moveForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    const moved = await reorder(tx, routeRules, repo, id, direction);
    if (!moved) return;
    await tx.insert(auditEvents).values({
      actor,
      action: "route_rule.reorder",
      target: repo,
      ...moved,
    });
  });
  back(page, "notice", "Saved the rule order.");
}

export async function retireRule(form: FormData) {
  const page = routingPage(String(form.get("repo") ?? ""));
  const { id, repo, retire } = parse(retireForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    const [rule] = await tx
      .select({ name: routeRules.name, retiredAt: routeRules.retiredAt })
      .from(routeRules)
      .where(and(eq(routeRules.id, id), eq(routeRules.repo, repo)))
      .for("update");
    if (!rule || (rule.retiredAt === null) !== (retire === "retire")) return;
    const retiredAt = retire === "retire" ? new Date() : null;
    await tx.update(routeRules).set({ retiredAt }).where(eq(routeRules.id, id));
    await tx.insert(auditEvents).values({
      actor,
      action: `route_rule.${retire}`,
      target: `${repo}: ${rule.name}`,
      before: { retiredAt: rule.retiredAt },
      after: { retiredAt },
    });
  });
  back(
    page,
    "notice",
    retire === "retire" ? "Retired the rule." : "Restored the rule.",
  );
}

const lessonForm = z
  .object({
    id: z.union([z.literal("new"), z.uuid()]),
    repo: z.string().min(1),
    area: z.string().trim().min(1, "Name the area.").max(200),
    areaGlobs: globs,
    kind: z.enum(LESSON_KINDS),
    trigger: optional(2000),
    consequence: optional(2000),
    guard: z.string().trim().min(1, "Write the check or the guard.").max(2000),
    sourceRef: optional(500),
  })
  .refine(
    (l) => l.kind === "checklist" || (l.trigger && l.consequence),
    "A failure mode needs a trigger and a consequence.",
  )
  .transform((l) =>
    l.kind === "checklist" ? { ...l, trigger: null, consequence: null } : l,
  );

const memoryPage = (repo: string, area?: string) =>
  `/memory?repo=${encodeURIComponent(repo)}${area ? `&area=${encodeURIComponent(area)}` : ""}`;

const areaForm = z.object({
  repo: z.string().min(1),
  area: z.string().min(1),
  name: z.string().trim().min(1, "Name the area.").max(200),
  areaGlobs: globs,
});

// Holds one lock per repository's lessons until the transaction ends, so an
// area's folder check and its writes never interleave with another save.
async function lockLessons(tx: Transaction, repo: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`${repo}:lessons`}))`,
  );
}

// The folders of the repository's area with this name, or undefined for a new
// area. Every lesson in an area has the same folders.
async function areaGlobsOf(tx: Transaction, repo: string, area: string) {
  const [row] = await tx
    .select({ areaGlobs: lessons.areaGlobs })
    .from(lessons)
    .where(and(eq(lessons.repo, repo), eq(lessons.area, area)))
    .limit(1);
  return row?.areaGlobs;
}

// Renames an area or changes its folders on each of its lessons, retired ones
// included, so the area's rows keep one name and one set of globs. A rename
// never joins another area.
export async function saveArea(form: FormData) {
  const page = memoryPage(
    String(form.get("repo") ?? ""),
    String(form.get("area") ?? ""),
  );
  const { repo, area, name, areaGlobs } = parse(areaForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    await lockLessons(tx, repo);
    const before = await areaGlobsOf(tx, repo, area);
    if (!before) back(page, "error", "That area has no lessons.");
    const diff = changed(
      { area, areaGlobs: before },
      { area: name, areaGlobs },
    );
    if (diff.keys.length === 0) return;
    if (name !== area && (await areaGlobsOf(tx, repo, name))) {
      back(page, "error", `An area named ${name} already exists.`);
    }
    const inArea = and(eq(lessons.repo, repo), eq(lessons.area, area));
    await tx.update(lessons).set({ area: name, areaGlobs }).where(inArea);
    await tx.insert(auditEvents).values({
      actor,
      action: "lesson_area.update",
      target: `${repo}: ${area}`,
      before: diff.before,
      after: diff.after,
    });
  });
  back(memoryPage(repo, name), "notice", `Saved the area ${name}.`);
}

export async function saveLesson(form: FormData) {
  const page = memoryPage(
    String(form.get("repo") ?? ""),
    String(form.get("area") ?? ""),
  );
  const { id, repo, ...values } = parse(lessonForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    await lockLessons(tx, repo);
    const globs = await areaGlobsOf(tx, repo, values.area);
    if (globs && JSON.stringify(globs) !== JSON.stringify(values.areaGlobs)) {
      back(
        page,
        "error",
        `The area ${values.area} already exists with other folders. Add the lesson on that area's page.`,
      );
    }
    if (id === "new") {
      const [{ next }] = await tx
        .select({
          next: sql<number>`coalesce(max(${lessons.position}), 0) + 1`,
        })
        .from(lessons)
        .where(eq(lessons.repo, repo));
      const lesson = { ...values, source: "manual" as const };
      await tx.insert(lessons).values({ repo, position: next, ...lesson });
      await tx.insert(auditEvents).values({
        actor,
        action: "lesson.create",
        target: `${repo}: ${values.area}`,
        after: lesson,
      });
      return;
    }
    const [before] = await tx
      .select()
      .from(lessons)
      .where(and(eq(lessons.id, id), eq(lessons.repo, repo)))
      .for("update");
    if (!before) back(page, "error", "That lesson no longer exists.");
    const diff = changed(before, values);
    if (diff.keys.length === 0) return;
    await tx.update(lessons).set(values).where(eq(lessons.id, id));
    await tx.insert(auditEvents).values({
      actor,
      action: "lesson.update",
      target: `${repo}: ${before.area}: ${before.guard.slice(0, 80)}`,
      before: diff.before,
      after: diff.after,
    });
  });
  back(
    memoryPage(repo, values.area),
    "notice",
    `Saved the lesson in ${values.area}.`,
  );
}

export async function moveLesson(form: FormData) {
  const page = memoryPage(
    String(form.get("repo") ?? ""),
    String(form.get("area") ?? ""),
  );
  const { id, repo, direction } = parse(moveForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    const moved = await reorder(tx, lessons, repo, id, direction);
    if (!moved) return;
    await tx.insert(auditEvents).values({
      actor,
      action: "lesson.reorder",
      target: repo,
      ...moved,
    });
  });
  back(page, "notice", "Saved the lesson order.");
}

export async function retireLesson(form: FormData) {
  const page = memoryPage(
    String(form.get("repo") ?? ""),
    String(form.get("area") ?? ""),
  );
  const { id, repo, retire } = parse(retireForm, form, page);
  const actor = await requireWrite(repo, page);
  await getDb().transaction(async (tx) => {
    const [lesson] = await tx
      .select({
        area: lessons.area,
        guard: lessons.guard,
        retiredAt: lessons.retiredAt,
      })
      .from(lessons)
      .where(and(eq(lessons.id, id), eq(lessons.repo, repo)))
      .for("update");
    if (!lesson || (lesson.retiredAt === null) !== (retire === "retire")) {
      return;
    }
    const retiredAt = retire === "retire" ? new Date() : null;
    await tx.update(lessons).set({ retiredAt }).where(eq(lessons.id, id));
    await tx.insert(auditEvents).values({
      actor,
      action: `lesson.${retire}`,
      target: `${repo}: ${lesson.area}: ${lesson.guard.slice(0, 80)}`,
      before: { retiredAt: lesson.retiredAt },
      after: { retiredAt },
    });
  });
  back(
    page,
    "notice",
    retire === "retire" ? "Retired the lesson." : "Restored the lesson.",
  );
}

const dismissForm = z.object({
  id: z.uuid(),
  reviewId: z.uuid(),
  reason: z
    .string()
    .trim()
    .min(1, "Give a reason for the dismissal.")
    .max(2000),
});

// Dismisses the defect: this finding and each copy of it on the PR. Then each
// review that showed it concludes its check again. The person needs
// write access to the finding's repository.
export async function dismissFinding(form: FormData) {
  await requireUser();
  const reviewId = z.uuid().safeParse(form.get("reviewId")).data;
  const page = reviewId ? `/reviews/${reviewId}` : "/reviews";
  const { id, reason } = parse(dismissForm, form, page);
  const [finding] = await getDb()
    .select({ repo: findings.repo })
    .from(findings)
    .where(eq(findings.id, id));
  if (!finding) back(page, "error", "That finding no longer exists.");
  // The person may not be able to read the finding's repository, so the
  // reason does not name it.
  const actor = await requireWrite(
    finding.repo,
    page,
    "this finding's repository",
  );
  const reviewIds = await dismissFindings({ id }, actor, reason);
  if (!reviewIds?.length) {
    back(page, "error", "That finding was already dismissed.");
  }
  const checks = await checksUpdated(() => updateChecks(reviewIds));
  back(
    page,
    "notice",
    `Dismissed the finding and its repeats on this PR.${checks}`,
  );
}

// What the notice says about the GitHub checks that an action concluded again.
// A failed update is logged, and the next review of the head concludes it.
async function checksUpdated(
  update: () => Promise<{ updated: readonly unknown[]; failed: number }>,
) {
  const result = await update().catch(() => null);
  const heads = (n: number) => `${n} ${n === 1 ? "head" : "heads"}`;
  return [
    result && result.updated.length > 0
      ? ` Updated the GitHub check on ${heads(result.updated.length)}.`
      : "",
    !result || result.failed > 0
      ? ` The GitHub check on ${result ? heads(result.failed) : "each head"} could not be updated. The next review of a head updates its check.`
      : "",
  ].join("");
}
