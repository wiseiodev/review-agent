import { expect, it } from "vitest";
import { reportedOutcome, runnerOf } from "../agent/lib/test-report";

// What cargo 1.99.1 printed for `cargo test --locked --test login` in a
// workspace member, with stderr before stdout.
const CARGO = `   Compiling api v0.1.0 (/work/crates/api)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 2.85s
     Running tests/login.rs (/work/target/debug/deps/login-0eace846cc0880ba)
error: test failed, to rerun pass \`--test login\`

running 3 tests
test skipped ... ignored
test adds ... ok
test bad ... FAILED

test result: FAILED. 1 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

it("reads which target Cargo ran, and the result of its tests", () => {
  const read = (report: string) =>
    reportedOutcome("cargo", report, "tests/login.rs");
  expect(read(CARGO)).toBe("failed");
  expect(read(CARGO.replace("1 passed; 1 failed", "2 passed; 0 failed"))).toBe(
    "passed",
  );
  for (const report of [
    CARGO.replace("Running tests/login.rs", "Running other/login.rs"),
    `     Running unittests src/lib.rs (/work/target/debug/deps/api-1)\n${CARGO}`,
    CARGO.replace("1 passed; 1 failed", "0 passed; 0 failed"),
    "error: no test target named `login`\n",
  ]) {
    expect(read(report)).toBeNull();
  }
});

it("reads no result from a report that it cannot read in full", () => {
  const junit = `<testsuites>\n\t<testcase name="a" file="/x/a.mjs"/>\n\t<!-- tests 1 -->\n\t<!-- pass 1 -->\n</testsuites>`;
  expect(reportedOutcome("node", junit, "/a.mjs")).toBe("passed");
  expect(
    reportedOutcome("node", junit.replace("</testsuites>", ""), "/a.mjs"),
  ).toBeNull();
  expect(reportedOutcome("vitest", "", "/a.ts")).toBeNull();
});

it("finds the runner that a test command starts", () => {
  expect(runnerOf("pnpm --filter api exec vitest run a.test.ts")).toBe(
    "vitest",
  );
  expect(runnerOf("cd crates/api && cargo test --locked --test a")).toBe(
    "cargo",
  );
  expect(runnerOf("pnpm exec tsx --test a.test.ts")).toBe("node");
  expect(runnerOf("pnpm exec jest a.test.ts")).toBeNull();
});
