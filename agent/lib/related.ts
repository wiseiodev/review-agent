import { logLine } from "./log";

export type Run = (
  command: string,
) => Promise<{ exitCode: number; stdout: string }>;

export interface ChangedSymbol {
  name: string;
  file: string;
  line: number;
}

export interface CalledName extends ChangedSymbol {
  users: number;
}

export interface ChangeNames {
  changedSymbols: ChangedSymbol[];
  moreChangedSymbols: number;
  calledNames: CalledName[];
  moreCalledNames: number;
}

export interface Related {
  definitions: { file: string; line: number }[];
  users: { file: string; lines: number[]; changed: boolean }[];
  tests: string[];
  more: number;
}

export const MAX_CHANGED_SYMBOLS = 60;
export const MAX_CALLED_NAMES = 40;
export const MAX_USER_FILES = 30;
export const MAX_TEST_FILES = 10;
export const MAX_LINES_PER_FILE = 8;
const MAX_NAME_USERS = 30;
const GREP_PER_FILE = 30;
const CANDIDATES = 150;

export const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const CODE = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "rs"];
const CODE_FILES = `${CODE.map((ext) => `'*.${ext}'`).join(" ")} ':(exclude)*.test.*' ':(exclude)*.spec.*'`;
const language = (file: string) => (file.endsWith(".rs") ? "rust" : "ts");

export const isTestFile = (file: string) =>
  /(^|\/)(__tests__|tests?|e2e)\//.test(file) ||
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) ||
  /_tests?\.rs$/.test(file);

const TS_DEFINITION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|enum|namespace)\s+([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]|^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)|^\s+(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)|^\s+(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::[^={]+)?\{\s*$/;
const RUST_DEFINITION =
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?(?:fn|struct|enum|trait|type|mod|static|const|union)\s+([A-Za-z_]\w*)/;

export function definedName(line: string, file: string): string | null {
  const match = (language(file) === "rust" ? RUST_DEFINITION : TS_DEFINITION)
    .exec(line)
    ?.slice(1)
    .find(Boolean);
  return match && !KEYWORDS.has(match) ? match : null;
}

const KEYWORDS = new Set(
  "if for while switch catch function return typeof await async new super require import export from fn match let const var else loop use pub impl where self crate Some Ok Err None Box Vec String Option Result Promise Array Object Number Boolean Error Map Set Date JSON Math console describe it test expect".split(
    " ",
  ),
);
// A name with 2 or more words (getId, fooBar, FooBar, foo_bar). A one-word name
// such as `map` or `data` is in too many files to relate two of them, and
// counting it costs seconds.
const specific = (name: string) =>
  name.length >= 4 && /[a-z][A-Z]|[A-Z]{2}[a-z]|[A-Za-z]_[A-Za-z]/.test(name);
const CALL = /(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*!?(?:\?\.)?\(/g;
const JSX = /<([A-Z][\w$]*)/g;
const IMPORT = /^\s*(?:import|use)\b|^\s*export\s*\{[^}]*\}\s*from\b/;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

function namesOn(line: string, file: string): string[] {
  const code = line.replace(/\s\/\/.*$/, "");
  if (/^\s*(\/\/|\*|\/\*)/.test(code)) return [];
  const found: string[] = [];
  if (IMPORT.test(code)) {
    const list = code
      .replace(/\bfrom\s+['"].*$/, "")
      .replace(/\bas\s+\w+/g, "");
    found.push(...(list.match(IDENTIFIER) ?? []));
  } else {
    for (const m of code.matchAll(CALL)) found.push(m[1]);
    if (language(file) === "ts")
      for (const m of code.matchAll(JSX)) found.push(m[1]);
  }
  const defined = definedName(code, file);
  return found.filter(
    (name) => specific(name) && name !== defined && !KEYWORDS.has(name),
  );
}

// Git quotes a path with a tab, a double quote, a backslash, or a newline.
const ESCAPES: Record<string, string> = {
  t: "\t",
  n: "\n",
  r: "\r",
  '"': '"',
  "\\": "\\",
};
export function unquotePath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path
    .slice(1, -1)
    .replace(/\\(?:([0-7]{3})|(.))/g, (_, octal, char) =>
      octal
        ? String.fromCharCode(Number.parseInt(octal, 8))
        : (ESCAPES[char] ?? char),
    );
}

interface Diffed {
  file: string;
  line: number;
  text: string;
  added: boolean;
  removed?: boolean;
  hunk: number;
}

// The lines of each changed function, with the changed lines marked. -W shows
// the whole function around each hunk, so a call that the change leaves in
// place still counts as a name that the changed function calls.
function parseDiff(diff: string): Diffed[] {
  const lines: Diffed[] = [];
  let file = "";
  let line = 0;
  let inHunk = false;
  let hunk = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) {
      inHunk = false;
      file = "";
    } else if (!inHunk && row.startsWith("+++ ")) {
      file = unquotePath(row.slice(4).replace(/\t$/, "")).replace(/^b\//, "");
    } else if (row.startsWith("@@")) {
      inHunk = true;
      hunk++;
      line = Number(/\+(\d+)/.exec(row)?.[1] ?? 0);
    } else if (inHunk && file && row.startsWith("+")) {
      lines.push({ file, line: line++, text: row.slice(1), added: true, hunk });
    } else if (inHunk && file && row.startsWith("-")) {
      lines.push({
        file,
        line,
        text: row.slice(1),
        added: true,
        removed: true,
        hunk,
      });
    } else if (inHunk && file && row.startsWith(" ")) {
      lines.push({
        file,
        line: line++,
        text: row.slice(1),
        added: false,
        hunk,
      });
    }
  }
  return lines;
}

// The distance of each line to the nearest added line of its hunk.
function distances(lines: Diffed[]): number[] {
  const result = lines.map(() => Number.POSITIVE_INFINITY);
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && lines[i - 1].hunk !== lines[i].hunk) last = -1;
    if (lines[i].added) last = i;
    if (last >= 0) result[i] = i - last;
  }
  let next = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (i < lines.length - 1 && lines[i + 1].hunk !== lines[i].hunk) next = -1;
    if (lines[i].added) next = i;
    if (next >= 0) result[i] = Math.min(result[i], next - i);
  }
  return result;
}

const mapOutput = (stdout: string) =>
  stdout.split("\n").filter((row) => row.length > 0);

// Files that use each name as a whole word at the head, without test files. A
// file whose every matching line defines the name has no use to compare.
async function filesOf(
  run: Run,
  head: string,
  names: string[],
): Promise<Map<string, Set<string>>> {
  const files = new Map<string, Set<string>>();
  for (let i = 0; i < names.length; i += 60) {
    const chunk = new Set(names.slice(i, i + 60));
    const patterns = [...chunk].map((name) => `-e ${quote(name)}`).join(" ");
    const result = await run(
      `git grep -z -n -w -F -I --no-color ${patterns} ${head} -- ${CODE_FILES}`,
    );
    if (result.exitCode > 1) throw new Error("The name count failed.");
    const prefix = `${head}:`;
    for (const row of mapOutput(result.stdout)) {
      const [path, , text = ""] = row.split("\0");
      if (!path.startsWith(prefix)) continue;
      const file = path.slice(prefix.length);
      if (isTestFile(file)) continue;
      const defined = definedName(text, file);
      for (const name of new Set(text.match(IDENTIFIER) ?? []))
        if (chunk.has(name) && name !== defined)
          files.set(name, (files.get(name) ?? new Set()).add(file));
    }
  }
  return files;
}

const indentOf = (text: string) => text.length - text.trimStart().length;
// A closing line counts as deeper than its own indentation, so it belongs to
// the definition that it closes.
const depthOf = (text: string) =>
  indentOf(text) + (/^\s*[}\])]/.test(text) ? 1 : 0);

// The changed symbols, and which lines give their called names. The
// definitions that enclose a line are the nearest earlier definition lines of
// its hunk with less indentation, from the inside out. A removed line uses its
// removed text, defines nothing, and gives no name.
//   a. An added line that defines a name lists it.
//   b. Another changed line lists the innermost enclosing definition.
//   c. A blank changed line, or a line with no enclosing definition, lists the
//      earlier definition of its hunk with the least indentation (the nearest
//      of equals).
// A changed line gives its names. An unchanged line gives them when one
// definition that encloses it is listed.
function scanDefinitions(lines: Diffed[]): {
  symbols: ChangedSymbol[];
  counts: boolean[];
} {
  const symbols = new Map<string, ChangedSymbol>();
  const listed = new Set<number>();
  const list = (index: number) => {
    listed.add(index);
    const { file, line, text } = lines[index];
    const name = definedName(text, file);
    if (name) symbols.set(`${file}\0${name}\0${line}`, { name, file, line });
  };
  const chains: number[][] = lines.map(() => []);
  for (let start = 0; start < lines.length; ) {
    let end = start;
    while (end < lines.length && lines[end].hunk === lines[start].hunk) end++;
    const defs: number[] = [];
    for (let i = start; i < end; i++) {
      const l = lines[i];
      const blank = l.text.trim() === "";
      const defines = !l.removed && !blank && definedName(l.text, l.file);
      const changed = l.added || l.removed;
      const before = defs.filter((d) => d < i);
      let limit = depthOf(l.text);
      for (let k = before.length - 1; k >= 0; k--) {
        const indent = indentOf(lines[before[k]].text);
        if (indent < limit) {
          chains[i].push(before[k]);
          limit = indent;
        }
      }
      if (changed) {
        if (l.added && !l.removed && defines) list(i);
        else if (!blank && chains[i].length) list(chains[i][0]);
        else {
          let best = -1;
          for (const d of before)
            if (
              best < 0 ||
              indentOf(lines[d].text) <= indentOf(lines[best].text)
            )
              best = d;
          if (best >= 0) list(best);
        }
      }
      if (defines) defs.push(i);
    }
    start = end;
  }
  return {
    symbols: [...symbols.values()],
    counts: lines.map(
      (l, i) => !l.removed && (l.added || chains[i].some((d) => listed.has(d))),
    ),
  };
}

// Stores the change's base in the checkout, so `related` finds the changed
// files without the review passing a SHA.
export async function storeBase(run: Run, base: string): Promise<void> {
  const result = await run(`git config review.base ${quote(base)}`);
  if (result.exitCode !== 0) throw new Error("The base could not be stored.");
}

export async function changeNames(
  run: Run,
  base: string,
  head: string,
  files: readonly string[] | null = null,
): Promise<ChangeNames> {
  const diff = await run(
    `git -c core.quotePath=false diff -U0 -W --no-ext-diff --no-textconv --no-renames --no-color ${base}...${head} -- ${CODE_FILES}`,
  );
  if (diff.exitCode !== 0)
    throw new Error("The change names could not be read.");
  const change = parseDiff(diff.stdout).filter((l) => !isTestFile(l.file));
  const only = files && new Set(files);
  const lines = only ? change.filter((l) => only.has(l.file)) : change;

  const { symbols, counts: callable } = scanDefinitions(lines);

  // Each file's names nearest to its changed lines come first, so a large
  // change leaves no file out. Only the first CANDIDATES names are counted,
  // because each count is a search of the whole repository.
  const apart = distances(lines);
  const called = new Map<string, ChangedSymbol & { apart: number }>();
  lines.forEach((l, i) => {
    if (!callable[i]) return;
    for (const name of namesOn(l.text, l.file)) {
      const seen = called.get(name);
      if (!seen || apart[i] < seen.apart)
        called.set(name, { name, file: l.file, line: l.line, apart: apart[i] });
    }
  });
  const taken = new Map<string, number>();
  const candidates = [...called.values()]
    .sort((a, b) => a.apart - b.apart)
    .map((entry) => {
      const rank = taken.get(entry.file) ?? 0;
      taken.set(entry.file, rank + 1);
      return { entry, rank };
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, CANDIDATES)
    .map((c) => c.entry);
  const counts = await filesOf(
    run,
    head,
    candidates.map((c) => c.name),
  );
  const touched = new Set(change.map((l) => l.file));
  const eligible = candidates
    .map((entry) => {
      const files = [...(counts.get(entry.name) ?? [])].filter(
        (file) => file !== entry.file,
      );
      return {
        entry,
        users: files.length,
        outside: files.some((file) => !touched.has(file)),
      };
    })
    .filter((c) => c.users > 0 && c.users <= MAX_NAME_USERS);
  const turns = new Map<string, number>();
  const users = eligible
    .sort((a, b) => a.entry.apart - b.entry.apart)
    .map((c) => {
      const key = `${c.outside}\0${c.entry.file}`;
      const turn = turns.get(key) ?? 0;
      turns.set(key, turn + 1);
      return { ...c, turn };
    })
    .sort((a, b) => Number(b.outside) - Number(a.outside) || a.turn - b.turn)
    .map(({ entry: { apart: _apart, ...entry }, users }) => ({
      ...entry,
      users,
    }));

  const changedSymbols = symbols;
  return {
    changedSymbols: changedSymbols.slice(0, MAX_CHANGED_SYMBOLS),
    moreChangedSymbols: Math.max(
      0,
      changedSymbols.length - MAX_CHANGED_SYMBOLS,
    ),
    calledNames: users.slice(0, MAX_CALLED_NAMES),
    moreCalledNames: Math.max(0, users.length - MAX_CALLED_NAMES),
  };
}

export const NAME_PATTERN = /^[^\n\r\0]{3,200}$/;

// One hop for a name at the checkout's head: where it is defined, which files
// hold it, and which of those files the change touches.
export async function relatedTo(
  run: Run,
  name: string,
  base: string,
  head: string,
): Promise<Related> {
  if (!NAME_PATTERN.test(name))
    throw new Error("The name needs 3 to 200 characters on one line.");
  const [grep, changedFiles] = await Promise.all([
    run(
      `git grep -z -n -w -F -I --no-color -m ${GREP_PER_FILE} -e ${quote(name)} ${head}`,
    ),
    run(
      `git -c core.quotePath=false diff --name-only -z --no-renames ${base}...${head}`,
    ),
  ]);
  if (grep.exitCode > 1 || changedFiles.exitCode !== 0)
    throw new Error("The search failed.");
  const changed = new Set(changedFiles.stdout.split("\0").filter(Boolean));
  const prefix = `${head}:`;
  const definitions: Related["definitions"] = [];
  const byFile = new Map<string, number[]>();
  for (const row of mapOutput(grep.stdout)) {
    const [path, number, text = ""] = row.split("\0");
    if (!path.startsWith(prefix)) continue;
    const file = path.slice(prefix.length);
    if (!isTestFile(file) && definedName(text, file) === name)
      definitions.push({ file, line: Number(number) });
    byFile.set(file, [...(byFile.get(file) ?? []), Number(number)]);
  }
  const files = [...byFile.keys()].sort();
  const tests = files.filter(isTestFile);
  const code = files
    .filter((file) => !isTestFile(file))
    .map((file) => ({
      file,
      lines: (byFile.get(file) ?? []).slice(0, MAX_LINES_PER_FILE),
      changed: changed.has(file),
    }))
    .sort((a, b) => Number(b.changed) - Number(a.changed));
  return {
    definitions: definitions.slice(0, MAX_USER_FILES),
    users: code.slice(0, MAX_USER_FILES),
    tests: tests.slice(0, MAX_TEST_FILES),
    more:
      Math.max(0, code.length - MAX_USER_FILES) +
      Math.max(0, tests.length - MAX_TEST_FILES),
  };
}

interface SandboxLike {
  run(options: {
    command: string;
  }): PromiseLike<{ exitCode: number; stdout: string }>;
}

export const inWorkspace =
  (sandbox: SandboxLike): Run =>
  async (command) => {
    const result = await sandbox.run({
      command: `cd /workspace && ${command}`,
    });
    return { exitCode: result.exitCode, stdout: result.stdout };
  };

// The lists that a checkout returns. A failed read gives null and never stops
// the review. The log line holds sizes only.
export async function listChange(
  sandbox: SandboxLike,
  sessionId: string,
  base: string,
  head: string,
  files: readonly string[] | null = null,
): Promise<ChangeNames | null> {
  const run = inWorkspace(sandbox);
  try {
    await storeBase(run, base).catch(() =>
      run("git config --unset review.base"),
    );
    const names = await changeNames(run, base, head, files);
    logLine("info", "related.listed", {
      sessionId,
      changedSymbols: names.changedSymbols.length,
      moreChangedSymbols: names.moreChangedSymbols,
      calledNames: names.calledNames.length,
      moreCalledNames: names.moreCalledNames,
    });
    return names;
  } catch {
    logLine("warn", "related.listed", {
      sessionId,
      failed: true,
      changedSymbols: null,
      calledNames: null,
    });
    return null;
  }
}
