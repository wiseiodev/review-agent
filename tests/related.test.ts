import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  changeNames,
  listChange,
  type Run,
  relatedTo,
  unquotePath,
} from "../agent/lib/related";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function repository(
  base: Record<string, string>,
  head: Record<string, string | null>,
) {
  const dir = mkdtempSync(join(tmpdir(), "related-"));
  folders.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const write = (files: Record<string, string | null>) => {
    for (const [file, content] of Object.entries(files)) {
      const path = join(dir, file);
      if (content === null) rmSync(path, { force: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
    }
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const baseSha = write(base);
  const headSha = write(head);
  const run: Run = async (command) => {
    try {
      return {
        exitCode: 0,
        stdout: execFileSync("sh", ["-c", command], {
          cwd: dir,
          encoding: "utf8",
        }),
      };
    } catch (error) {
      const { status, stdout } = error as { status: number; stdout: string };
      return { exitCode: status ?? 1, stdout: stdout ?? "" };
    }
  };
  return { run, baseSha, headSha, git };
}

describe("changeNames and relatedTo for TypeScript", () => {
  const base = {
    "src/orders.ts": "export function loadOrders() {\n  return [];\n}\n",
    "src/workflow.ts":
      "import { fillPublishedData } from './fill'\nexport async function runWorkflow() {\n  await fillPublishedData()\n}\n",
    "src/fill.ts": "export async function fillPublishedData() {}\n",
    "src/other.ts":
      "import { fillPublishedData } from './fill'\nexport async function otherWorkflow() {\n  await fillPublishedData()\n}\n",
    "src/other.test.ts": "fillPublishedData()\n",
  };
  const head = {
    "src/orders.ts":
      "export function loadOrders() {\n  return [];\n}\nexport const MAX_ORDERS = 5\nexport interface OrderRow {\n  id: string\n}\n",
    "src/workflow.ts":
      "import { fillPublishedData } from './fill'\nexport async function runWorkflow() {\n  await fillPublishedData()\n  await loadOrders()\n}\n",
  };

  it("lists the symbols that the change defines and the names that its function calls, without a name whose only other file defines it", async () => {
    const { run, baseSha, headSha } = repository(base, head);
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols).toEqual(
      expect.arrayContaining([
        { name: "MAX_ORDERS", file: "src/orders.ts", line: 4 },
        { name: "OrderRow", file: "src/orders.ts", line: 5 },
        { name: "runWorkflow", file: "src/workflow.ts", line: 2 },
      ]),
    );
    expect(names.moreChangedSymbols).toBe(0);
    expect(
      names.calledNames.map(({ name, users }) => ({ name, users })),
    ).toEqual([{ name: "fillPublishedData", users: 1 }]);
  });

  it("lists only the given files of the change, as for a later review's changedSince", async () => {
    const { run, baseSha, headSha } = repository(base, head);
    const named = async (files: string[] | null) => {
      const names = await changeNames(run, baseSha, headSha, files);
      return {
        symbols: names.changedSymbols.map((s) => s.name),
        called: names.calledNames.map((n) => n.name),
      };
    };
    expect(await named(["src/orders.ts"])).toEqual({
      symbols: ["MAX_ORDERS", "OrderRow"],
      called: [],
    });
    expect(await named(["src/workflow.ts"])).toEqual({
      symbols: ["runWorkflow"],
      called: ["fillPublishedData"],
    });
    expect(await named([])).toEqual({ symbols: [], called: [] });
    expect(await changeNames(run, baseSha, headSha, null)).toEqual(
      await changeNames(run, baseSha, headSha),
    );
    expect((await named(null)).symbols).toHaveLength(3);
  });

  it("counts a file of the change outside the given files as inside the change for the order, as related marks it changed", async () => {
    const { run, baseSha, headSha } = repository(
      {
        "src/a.ts": "export function run() {\n  return 1\n}\n",
        "src/c.ts": "export function other() {\n  helperTwo()\n}\n",
        "src/def.ts":
          "export function helperOne() {}\nexport function helperTwo() {}\n",
      },
      {
        "src/a.ts":
          "export function run() {\n  helperOne()\n  helperTwo()\n  return 1\n}\n",
        "src/b.ts": "export function earlier() {\n  helperOne()\n}\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha, ["src/a.ts"]);
    expect(names.calledNames.map((n) => n.name)).toEqual([
      "helperTwo",
      "helperOne",
    ]);
  });

  it("finds the definitions, the users with the changed file first, and the tests", async () => {
    const { run, baseSha, headSha } = repository(base, head);
    expect(await relatedTo(run, "fillPublishedData", baseSha, headSha)).toEqual(
      {
        definitions: [{ file: "src/fill.ts", line: 1 }],
        users: [
          { file: "src/workflow.ts", lines: [1, 3], changed: true },
          { file: "src/fill.ts", lines: [1], changed: false },
          { file: "src/other.ts", lines: [1, 3], changed: false },
        ],
        tests: ["src/other.test.ts"],
        more: 0,
      },
    );
  });

  it("finds a string that is not an identifier", async () => {
    const { run, baseSha, headSha } = repository(
      { "a.ts": "const a = 1\n" },
      { "link.tsx": "const href = '/app/documents/new?x=1'\n" },
    );
    const found = await relatedTo(run, "/app/documents/new", baseSha, headSha);
    expect(found.users).toEqual([
      { file: "link.tsx", lines: [1], changed: true },
    ]);
    await expect(relatedTo(run, "ab", baseSha, headSha)).rejects.toThrow();
  });

  it("leaves out a called name that more than 30 other files hold", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 31; i++)
      files[`src/user${i}.ts`] = "sharedHelperName()\n";
    for (let i = 0; i < 2; i++) files[`src/few${i}.ts`] = "fewUsersHelper()\n";
    const { run, baseSha, headSha } = repository(
      { "src/a.ts": "export const a = 1\n" },
      {
        ...files,
        "src/a.ts":
          "export const a = 1\nexport function change() {\n  sharedHelperName()\n  sameFileHelper()\n  fewUsersHelper()\n}\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.calledNames.map((n) => n.name)).toEqual(["fewUsersHelper"]);
    const found = await relatedTo(run, "sharedHelperName", baseSha, headSha);
    expect(found.users).toHaveLength(30);
    expect(found.more).toBe(2);
  });
});

describe("changeNames and relatedTo for Rust", () => {
  it("lists the items that the change defines and the functions that it calls", async () => {
    const { run, baseSha, headSha } = repository(
      {
        "src/lib.rs": "pub fn old_name() {}\n",
        "src/rates.rs": "pub fn publish_rates() {}\n",
        "src/job.rs": "fn nightly() {\n    publish_rates();\n}\n",
      },
      {
        "src/lib.rs":
          "pub fn old_name() {}\npub struct RateRow {\n    id: u32,\n}\nimpl RateRow {\n    pub async fn refresh(&self) {\n        publish_rates();\n    }\n}\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols).toEqual(
      expect.arrayContaining([
        { name: "RateRow", file: "src/lib.rs", line: 2 },
        { name: "refresh", file: "src/lib.rs", line: 6 },
      ]),
    );
    expect(names.calledNames).toEqual([
      expect.objectContaining({ name: "publish_rates", users: 1 }),
    ]);
    const found = await relatedTo(run, "publish_rates", baseSha, headSha);
    expect(found.definitions).toEqual([{ file: "src/rates.rs", line: 1 }]);
    expect(found.users.map((u) => [u.file, u.changed])).toEqual([
      ["src/lib.rs", true],
      ["src/job.rs", false],
      ["src/rates.rs", false],
    ]);
  });
});

describe("a failed search", () => {
  it("throws, so the tool and the checkout can report it", async () => {
    const failing: Run = async () => ({ exitCode: 128, stdout: "" });
    await expect(changeNames(failing, "a", "b")).rejects.toThrow();
    await expect(relatedTo(failing, "someName", "a", "b")).rejects.toThrow();
  });
});

describe("regressions from the first review", () => {
  it("names the function around a changed line, and no declaration as a call", async () => {
    const { run, baseSha, headSha } = repository(
      {
        "src/lib.rs":
          "impl RateRow {\n    pub async fn refresh(&self) {\n        let a = 1;\n    }\n}\n",
        "src/job.rs": "fn nightly() {\n    publish_rates();\n}\n",
      },
      {
        "src/lib.rs":
          "impl RateRow {\n    pub async fn refresh(&self) {\n        let a = 2;\n    }\n}\npub fn publish_rates() {}\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols.map((s) => s.name)).toEqual([
      "refresh",
      "publish_rates",
    ]);
    expect(names.calledNames).toEqual([]);
  });

  it("orders the names: one for each file in turn, a name with a user outside the change first", async () => {
    const calls = (...names: string[]) =>
      `${names.map((n) => `${n}()`).join("\n")}\n`;
    const { run, baseSha, headSha } = repository(
      {
        "a.ts": "export const a = 1\n",
        "b.ts": "export const b = 1\n",
        "outside.ts": calls("outerHelper", "twinHelper"),
      },
      {
        "a.ts": `export function runA() {\n${calls("innerHelper", "outerHelper")}}\n`,
        "b.ts": `export function runB() {\n${calls("innerHelper", "twinHelper")}}\n`,
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    const order = names.calledNames.map((n) => [n.file, n.name]);
    expect(order.slice(0, 2)).toEqual(
      expect.arrayContaining([
        ["a.ts", "outerHelper"],
        ["b.ts", "twinHelper"],
      ]),
    );
    expect(order[2]).toEqual(["a.ts", "innerHelper"]);
  });

  it("fails when git grep fails although the diff succeeds", async () => {
    const { run, baseSha, headSha } = repository(
      { "a.ts": "const a = 1\n" },
      { "a.ts": "const a = 1\nsomeName()\n" },
    );
    const grepFails: Run = (command) =>
      command.startsWith("git grep")
        ? Promise.resolve({ exitCode: 128, stdout: "" })
        : run(command);
    await expect(
      relatedTo(grepFails, "someName", baseSha, headSha),
    ).rejects.toThrow();
  });

  it("keeps the changed file and the count when one file holds many matches", async () => {
    const many = Array.from({ length: 5000 }, () => "manyMatchesName()").join(
      "\n",
    );
    const { run, baseSha, headSha } = repository(
      { "a.ts": `${many}\n`, "z.ts": "const z = 1\n" },
      { "z.ts": "manyMatchesName()\n" },
    );
    const found = await relatedTo(run, "manyMatchesName", baseSha, headSha);
    expect(found.users.map((u) => [u.file, u.changed])).toEqual([
      ["z.ts", true],
      ["a.ts", false],
    ]);
  });

  it("names the enclosing function for a deletion, a nested definition, a method, and a path with a space", async () => {
    const { run, baseSha, headSha } = repository(
      {
        "src/pay.ts":
          "export function chargeCard() {\n  guardAmount()\n  return 1\n}\nexport function outer() {\n  function format(x: number) {\n    return x\n  }\n  return format(1)\n}\n",
        "src/svc.ts":
          "export class Service {\n  finishWork() {\n    return true\n  }\n}\n",
        "src/rate list.ts": "export const a = 1\n",
        "src/other.ts": "sharedWork()\nfinishWork()\n",
      },
      {
        "src/pay.ts":
          "export function chargeCard() {\n  return 1\n}\nexport function outer() {\n  function format(x: number) {\n    return x\n  }\n  return format(2)\n}\n",
        "src/svc.ts":
          "export class Service {\n  finishWork() {\n    return false\n  }\n}\n",
        "src/rate list.ts": "export const a = 1\nsharedWork()\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols.map((s) => s.name).sort()).toEqual([
      "chargeCard",
      "finishWork",
      "outer",
    ]);
    expect(names.calledNames.map((n) => [n.file, n.name])).toEqual([
      ["src/rate list.ts", "sharedWork"],
    ]);
  });

  it("keeps a multiline signature open, skips calls in unchanged siblings, and lists a short two-word name", async () => {
    const { run, baseSha, headSha } = repository(
      {
        "src/report.ts":
          "export class Report {\n  runReport() {\n    return 1\n  }\n  cancelReport() {\n    cancelBooking()\n  }\n}\nexport function runOrder(\n  a: number,\n  b: number,\n) {\n  return a\n}\n",
        "src/other.ts": "cancelBooking()\ngetId()\nURLParser()\n",
      },
      {
        "src/report.ts":
          "export class Report {\n  runReport() {\n    return 2\n  }\n  cancelReport() {\n    cancelBooking()\n  }\n}\nexport function runOrder(\n  a: number,\n  b: number,\n) {\n  return getId(a) + new URLParser(a)\n}\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols.map((s) => s.name).sort()).toEqual([
      "runOrder",
      "runReport",
    ]);
    expect(names.calledNames.map((n) => n.name).sort()).toEqual([
      "URLParser",
      "getId",
    ]);
  });

  it("handles a local function constant, an optional call, and a quoted path", async () => {
    const defs: Record<string, string> = {};
    for (let i = 0; i < 31; i++)
      defs[`src/def${i}.ts`] =
        "export function host() {\n  const publishRates = () => {\n    return 1\n  }\n}\n";
    const { run, baseSha, headSha } = repository(
      {
        ...defs,
        "src/rates.ts":
          "export function runWork() {\n  const calculateRate = () => {\n    return 1\n  }\n  publishRates?.(1)\n}\n",
        "src/tab\tname.ts": "export const a = 1\n",
        "src/other.ts": "publishRates()\n",
      },
      {
        "src/rates.ts":
          "export function runWork() {\n  const calculateRate = () => {\n    return 2\n  }\n  publishRates?.(2)\n}\n",
        "src/tab\tname.ts": "export const a = 2\nexport function tabbed() {}\n",
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols.map((s) => [s.file, s.name]).sort()).toEqual([
      ["src/rates.ts", "calculateRate"],
      ["src/rates.ts", "runWork"],
      ["src/tab\tname.ts", "a"],
      ["src/tab\tname.ts", "tabbed"],
    ]);
    expect(names.calledNames.map((n) => [n.name, n.users])).toEqual([
      ["publishRates", 1],
    ]);
    const found = await relatedTo(run, "publishRates", baseSha, headSha);
    expect(found.definitions).toHaveLength(30);
    expect(unquotePath('"b/src/a\\tb\\".ts"')).toBe('b/src/a\tb".ts');
  });

  it("drops a stored base that cannot be replaced", async () => {
    const commands: string[] = [];
    const sandbox = {
      run: async ({ command }: { command: string }) => {
        commands.push(command);
        return {
          exitCode: command.includes("git config review.base") ? 1 : 128,
          stdout: "",
        };
      },
    };
    expect(
      await listChange(sandbox, "s", "a".repeat(40), "b".repeat(40)),
    ).toBeNull();
    expect(commands.some((c) => c.includes("--unset review.base"))).toBe(true);
  });

  it("keeps a deletion or a replacement after a one-line local function with its enclosing function", async () => {
    const base = (call: string) =>
      `export function runWork() {\n  const calculateRate = () => 1\n  ${call}\n  normalHelper()\n}\nexport function outerWork() {\n  const calcValue = () => 1\n  publishRates(1)\n}\n`;
    const { run, baseSha, headSha } = repository(
      {
        "src/work.ts": base("publishRates()"),
        "src/other.ts": "normalHelper()\npublishRates()\n",
      },
      {
        "src/work.ts": `export function runWork() {\n  const calculateRate = () => 1\n  normalHelper()\n}\nexport function outerWork() {\n  const calcValue = () => 1\n  publishRates(2)\n}\n`,
      },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols.map((s) => s.name).sort()).toEqual([
      "outerWork",
      "runWork",
    ]);
    expect(names.calledNames.map((n) => n.name).sort()).toEqual([
      "normalHelper",
      "publishRates",
    ]);
  });

  it("lists the function around a deleted blank line, with its unchanged call", async () => {
    const mail = (blank: string) =>
      `export function makeEmail() {\n  sendEmail(\`Hello\n${blank}world\`)\n}\n`;
    const { run, baseSha, headSha } = repository(
      { "src/mail.ts": mail("\n"), "src/other.ts": "sendEmail()\n" },
      { "src/mail.ts": mail("") },
    );
    const names = await changeNames(run, baseSha, headSha);
    expect(names.changedSymbols.map((s) => s.name)).toEqual(["makeEmail"]);
    expect(names.calledNames.map((n) => n.name)).toEqual(["sendEmail"]);
  });
});
