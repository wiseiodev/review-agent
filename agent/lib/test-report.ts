export type Runner = "vitest" | "node" | "cargo";

/** The runner that a test command starts, or null when none has a reader. */
export function runnerOf(command: string): Runner | null {
  if (/\bvitest\b/.test(command)) return "vitest";
  if (/\bcargo test\b/.test(command)) return "cargo";
  return command.includes(" --test ") ? "node" : null;
}

/** The command that also writes the report. Cargo prints its own. */
export function reporting(runner: Runner, command: string, report: string) {
  if (runner === "vitest") {
    return `${command} --reporter=json --outputFile=${report}`;
  }
  // Node's TAP output names no file, and its JUnit report does.
  if (runner === "node") {
    return command.replace(
      " --test ",
      ` --test --test-reporter=junit --test-reporter-destination=${report} `,
    );
  }
  return command;
}

interface VitestReport {
  testResults: { name: string; assertionResults: { status: string }[] }[];
}

export type Outcome = "passed" | "failed" | null;

const outcomeOf = (passed: number, failed: number): Outcome =>
  failed > 0 ? "failed" : passed > 0 ? "passed" : null;

/**
 * What the runner's report shows for the supplied file: its tests
 * passed or failed, or null when no test ran, another test file ran, or the
 * report cannot be read. `file` is the end of the path that the report gives
 * for the supplied file.
 */
export function reportedOutcome(
  runner: Runner,
  report: string,
  file: string,
): Outcome {
  if (runner === "cargo") {
    const targets = [
      ...report.matchAll(
        /^ *(?:Running (?:unittests )?(\S+) \(|Doc-tests (\S+))/gm,
      ),
    ];
    const results = [
      ...report.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed;/gm),
    ];
    return targets.length === 1 &&
      targets[0][1] === file &&
      results.length === 1
      ? outcomeOf(Number(results[0][1]), Number(results[0][2]))
      : null;
  }
  if (runner === "node") {
    const total = (name: string) =>
      Number(new RegExp(`<!-- ${name} (\\d+) -->`).exec(report)?.[1] ?? 0);
    // Node reports a file without a test, one that does not load, and one that
    // exits with an error as a test that has the file's path as its name.
    const other = report
      .split("\n")
      .filter((line) => line.trimStart().startsWith("<testcase "))
      .some((line) => {
        const name = / name="([^"]*)"/.exec(line)?.[1] ?? "";
        const from = / file="([^"]*)"/.exec(line)?.[1] ?? "";
        return !from.endsWith(file) || from.endsWith(`/${name}`);
      });
    // An empty suite has a test case, but the totals count no test.
    return !report.includes("</testsuites>") ||
      other ||
      total("tests") === 0 ||
      total("cancelled") > 0
      ? null
      : outcomeOf(total("pass"), total("fail"));
  }
  try {
    const { testResults } = JSON.parse(report) as VitestReport;
    if (!testResults.every((r) => r.name.endsWith(file))) return null;
    const statuses = testResults.flatMap((r) =>
      r.assertionResults.map((a) => a.status),
    );
    return outcomeOf(
      statuses.filter((status) => status === "passed").length,
      statuses.filter((status) => status === "failed").length,
    );
  } catch {
    return null;
  }
}
