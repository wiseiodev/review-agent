import type { ReviewResult } from "./review";
import { reportedOutcome, reporting, runnerOf } from "./test-report";

type Reproduction = NonNullable<
  ReviewResult["findings"][number]["reproduction"]
>;

/** The sandbox calls that the two-head test makes. */
export interface TestSandbox {
  run(input: {
    command: string;
  }): PromiseLike<{ exitCode: number; stdout: string; stderr: string }>;
  writeTextFile(input: { path: string; content: string }): PromiseLike<unknown>;
}

/** Both exit codes, or the reason that the test could not run. */
export type TwoHead =
  | { ran: true; exitAtLastHead: number; exitAtHead: number }
  | { ran: false; reason: string };

// One run's limit, so a hung test cannot hold the review.
const TEST_SECONDS = 180;

const SHA = /^[0-9a-f]{40}$/;
// A relative path of plain segments, so it needs no quoting in a command.
const PLAIN_PATH = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;

// Cargo's report names a target but not its package, so a Cargo command takes
// `-p` with the package that owns the `tests` folder.
async function testCommandFor(
  template: string,
  path: string,
  manifest: (file: string) => Promise<string>,
): Promise<{ command: string; cargoFile?: string } | null> {
  if (template.includes("<filter>")) {
    const rust = /^(?:(.+)\/)?(tests\/([^/.]+)\.rs)$/.exec(path);
    if (!rust) return null;
    const [, folder, cargoFile, target] = rust;
    const toml = await manifest(folder ? `${folder}/Cargo.toml` : "Cargo.toml");
    const name =
      /^\s*\[package\].*(?:\n(?!\s*\[).*)*?\n\s*name\s*=\s*["']([\w-]+)["']/m.exec(
        toml,
      )?.[1];
    if (!name) return null;
    const command = template
      .replace(/ --(?:workspace|all)(?![\w-])/g, "")
      .replace("<filter>", `-p ${name} --test ${target}`);
    return {
      command: folder ? `cd ${folder} && ${command}` : command,
      cargoFile,
    };
  }
  if (!template.includes("<package>")) {
    return { command: template.replace("<file>", path) };
  }
  const parts = path.split("/");
  while (parts.pop() !== undefined) {
    const folder = parts.join("/");
    try {
      const { name } = JSON.parse(
        await manifest(folder ? `${folder}/package.json` : "package.json"),
      );
      if (typeof name !== "string") continue;
      const file = folder ? path.slice(folder.length + 1) : path;
      return {
        command: template.replace("<package>", name).replace("<file>", file),
      };
    } catch {}
  }
  return null;
}

/** Whether the push broke what the test checks: it passed, and now it fails. */
export const brokenByPush = (test: TwoHead) =>
  test.ran && test.exitAtLastHead === 0 && test.exitAtHead !== 0;

/**
 * Runs a finding's test at the current head and at the last reviewed head. A
 * fix review admits a new finding only when the test passes at the last
 * reviewed head and fails at the current head. It does not prove what the test
 * asserts, because the review writes the test.
 *
 * Both runs must run one test:
 *
 * - The test is a file that neither head has, and it is written before each
 *   run.
 * - The tool builds the command from the repository's test command and that
 *   file (`testCommandFor`), and the review's command must match it.
 * - At each head, the runner's report shows that no other test file ran, and a
 *   passed or failed test that agrees with the exit code (`reportedOutcome`).
 *   An exit code alone cannot: a filter can match nothing or a tracked test,
 *   and a runner can exit with an error after its tests pass.
 * - Each run gets its own copy of the review's checkout, with its untracked
 *   files such as `node_modules`. So a file that one run writes cannot reach
 *   the other. State outside the checkout, such as a database, is not reset.
 */
export async function runAtBothHeads(
  sandbox: TestSandbox,
  input: {
    lastHead: string;
    headSha: string;
    reproduction: Reproduction;
    /** The repository's test command, or null for Node's test runner. */
    testCommand?: string | null;
  },
  workspace = "/workspace",
): Promise<TwoHead> {
  const { lastHead, headSha, reproduction } = input;
  if (!SHA.test(lastHead) || !SHA.test(headSha)) {
    return { ran: false, reason: "A head is not a full SHA." };
  }
  const test = reproduction.test;
  if (!test) {
    return {
      ran: false,
      reason:
        "The reproduction has no test file. Give the test as a new file, with its path and source, and a command that runs it.",
    };
  }
  const { path } = test;
  if (
    !PLAIN_PATH.test(path) ||
    path
      .split("/")
      .some((part) => [".", "..", ".git"].includes(part.toLowerCase())) ||
    path.startsWith(".git/")
  ) {
    return {
      ran: false,
      reason: `The test path \`${path}\` is not a plain relative path.`,
    };
  }
  const gitIn = (folder: string) =>
    `git -C ${folder} -c core.hooksPath=/dev/null -c advice.detachedHead=false`;
  const git = gitIn(workspace);
  const has = async (object: string) =>
    (await sandbox.run({ command: `${git} cat-file -e ${object}` }))
      .exitCode === 0;
  if (!(await has(`${lastHead}^{commit}`))) {
    return {
      ran: false,
      reason: `The last reviewed head \`${lastHead.slice(0, 7)}\` is not in the sandbox.`,
    };
  }
  // A checkout would replace a file that a head has, so the two runs would
  // not run one test.
  if ((await has(`${lastHead}:${path}`)) || (await has(`${headSha}:${path}`))) {
    return {
      ran: false,
      reason: `The test file \`${path}\` exists at a reviewed head. Give a new file with its own assertions.`,
    };
  }
  // By change time, which a test cannot set back. A failed search refuses too.
  const wrote = async (root: string) =>
    (
      await sandbox.run({
        command: `found=$(find ${workspace} -cnewer ${root}/stamp) && test -z "$found"`,
      })
    ).exitCode !== 0;
  const shared = {
    ran: false,
    reason:
      "A run wrote into the review's checkout, so the two runs are not separate. Send a test that writes only inside its own folder, by a relative path.",
  } as const;
  let touched = false;
  const template = input.testCommand ?? "node --test <file>";
  const unset = input.testCommand
    ? ""
    : " The repository's settings need a test command.";
  const named = await testCommandFor(
    template,
    path,
    async (file) =>
      (await sandbox.run({ command: `${git} show ${headSha}:${file}` })).stdout,
  );
  if (!named) {
    return {
      ran: false,
      reason: `The test command \`${template}\` cannot run the test file \`${path}\`. A Cargo test is a file in the \`tests\` folder of a package, and a \`<package>\` command needs a \`package.json\` with a name above the file.`,
    };
  }
  const runner = runnerOf(template);
  if (!runner) {
    return {
      ran: false,
      reason: `Only a Vitest, node:test, or Cargo report can prove a new finding, and the test command \`${template}\` starts none of them.`,
    };
  }
  if (reproduction.command !== named.command) {
    return {
      ran: false,
      reason: `The command does not run the test file \`${path}\`. Send \`${named.command}\` as the reproduction's command.${unset}`,
    };
  }
  const at = async (head: string) => {
    // On disk, because a copy of the dependencies can be large.
    const tmp = await sandbox.run({
      command: "mktemp -d /var/tmp/air-two-head-XXXXXXXX",
    });
    const root = tmp.stdout.trim();
    if (
      tmp.exitCode !== 0 ||
      !/^\/var\/tmp\/air-two-head-[a-zA-Z0-9]+$/.test(root)
    )
      return null;
    const copy = `${root}/checkout`;
    const report = `${root}/report`;
    try {
      const folder = path.includes("/")
        ? path.slice(0, path.lastIndexOf("/"))
        : ".";
      // An absolute link into the checkout would share a file between the runs.
      const relink = `find ${copy} -type l \\( -lname '${workspace}' -o -lname '${workspace}/*' \\) | while IFS= read -r link; do target=$(readlink "$link"); ln -sfn "${copy}\${target#${workspace}}" "$link"; done`;
      const setup = await sandbox.run({
        command: `cp -a ${workspace}/. ${copy} && ${gitIn(copy)} checkout -q --detach -f ${head} && ${relink} && mkdir -p ${copy}/${folder}`,
      });
      if (setup.exitCode !== 0) return null;
      await sandbox.writeTextFile({
        path: `${copy}/${path}`,
        content: test.content,
      });
      // pnpm would install again, because the copy has a new path.
      await sandbox.writeTextFile({
        path: `${root}/test.sh`,
        content: [
          "export pnpm_config_verify_deps_before_run=false CARGO_TERM_COLOR=never",
          `cd ${copy}`,
          reporting(runner, named.command, report),
          "",
        ].join("\n"),
      });
      await sandbox.run({ command: `touch ${root}/stamp` });
      const ran = await sandbox.run({
        command: `if command -v timeout >/dev/null 2>&1; then timeout ${TEST_SECONDS} bash ${root}/test.sh; else bash ${root}/test.sh; fi`,
      });
      touched ||= await wrote(root);
      const outcome = reportedOutcome(
        runner,
        runner === "cargo"
          ? `${ran.stderr}\n${ran.stdout}`
          : (await sandbox.run({ command: `cat ${report}` })).stdout,
        // A report gives the file's real path, so only its end is compared.
        named.cargoFile ??
          `${root.slice(root.lastIndexOf("/"))}/checkout/${path}`,
      );
      return {
        exit: ran.exitCode,
        proved: outcome === (ran.exitCode === 0 ? "passed" : "failed"),
      };
    } finally {
      await sandbox.run({ command: `rm -rf ${root}` });
    }
  };
  const atHead = await at(headSha);
  const prior = atHead?.proved ? await at(lastHead) : atHead;
  if (touched) return shared;
  if (!atHead || !prior) {
    return {
      ran: false,
      reason: "The checkout could not be copied for each head.",
    };
  }
  if (!atHead.proved || !prior.proved) {
    return {
      ran: false,
      reason: `The ${runner} report at ${atHead.proved ? "the last reviewed head" : "this head"} does not show that only \`${path}\` ran, with a test that passed or failed as the exit code says. Send a test file that the test command runs alone, with a test that is not skipped and that fails by an assertion.${runner === "node" ? " A node:test report names its file from Node 24.11.1." : ""}${unset}`,
    };
  }
  return { ran: true, exitAtLastHead: prior.exit, exitAtHead: atHead.exit };
}
