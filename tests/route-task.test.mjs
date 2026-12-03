import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { parseGitNameStatus } from "../scripts/engineering-policy.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");
const cliPath = path.join(repoRoot, "scripts", "route-task.mjs");

async function runCli(args, { cwd = repoRoot } = {}) {
  try {
    const result = await execFileAsync(process.execPath, [cliPath, ...args], { cwd });
    return { code: 0, ...result };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function git(cwd, ...args) {
  return execFileAsync("git", args, { cwd });
}

async function createGitRepo() {
  const root = await mkdtemp(path.join(tmpdir(), "kidbot-route-task-"));
  await mkdir(path.join(root, ".agents"));
  await writeFile(path.join(root, ".agents", "engineering-policy.json"), JSON.stringify({
    version: 1,
    rules: [
      { id: "protected", classification: "protected", patterns: ["package.json"], requiresHumanReview: true },
      { id: "review", classification: "review-only", patterns: ["**/*.md", "*.md"], requiresHumanReview: false },
      { id: "standard", classification: "standard", patterns: ["**/*.mjs", "*.mjs"], requiresHumanReview: false },
    ],
    verification: {
      "review-only": [],
      standard: ["pnpm test"],
      protected: ["pnpm run verify:local"],
    },
  }));
  await mkdir(path.join(root, ".agents", "specialists"));
  await writeFile(path.join(root, ".agents", "specialists", "reviewer.md"), "# Reviewer\n");
  await writeFile(path.join(root, ".agents", "specialists.json"), JSON.stringify({
    version: 1,
    specialists: [{
      id: "reviewer",
      instructions: ".agents/specialists/reviewer.md",
      description: "Review protected changes.",
      classifications: ["protected"],
      patterns: [],
    }],
  }));
  await git(root, "init");
  await git(root, "config", "user.email", "router@example.test");
  await git(root, "config", "user.name", "Router Test");
  await writeFile(path.join(root, "README.md"), "base\n");
  await writeFile(path.join(root, "package.json"), "{}\n");
  await writeFile(path.join(root, "tracked.mjs"), "export const base = true;\n");
  await writeFile(path.join(root, "deleted.mjs"), "delete me\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "base");
  return root;
}

test("classifies explicit protected scope and emits stable JSON", async () => {
  const first = await runCli(["--json", "package.json"]);
  const second = await runCli(["--json", "package.json"]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.deepEqual(JSON.parse(first.stdout), {
    classification: "protected",
    paths: ["package.json"],
    matchedRuleIds: ["protected-engineering-surfaces", "standard-repository-content"],
    commands: ["pnpm run verify:local"],
    requiresHumanReview: true,
    soloMaintainerAlternative: "independent technical review and passing required CI",
    specialists: [{
      id: "reviewer",
      description: "Review non-trivial protected changes for correctness and containment.",
      instructions: ".agents/specialists/reviewer.md",
      reasons: ["classification:protected"],
    }, {
      id: "tester",
      description: "Plan regression coverage and assess verification evidence.",
      instructions: ".agents/specialists/tester.md",
      reasons: ["path:package.json"],
    }],
  });
});

test("classifies explicit review-only scope", async () => {
  const result = await runCli(["README.md"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /classification: review-only/);
  assert.match(result.stdout, /paths: README\.md/);
  assert.match(result.stdout, /human review: not required/);
  assert.match(result.stdout, /specialists: none/);
  assert.doesNotMatch(result.stdout, /solo-maintainer alternative/);
});

test("text output emits one stable line per specialist", async () => {
  const result = await runCli(["package.json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /solo-maintainer alternative: independent technical review and passing required CI/);
  assert.match(result.stdout, /specialist: reviewer \(classification:protected\) -> \.agents\/specialists\/reviewer\.md/);
  assert.match(result.stdout, /specialist: tester \(path:package\.json\) -> \.agents\/specialists\/tester\.md/);
});

test("accepts the pnpm argument separator before options", async () => {
  const result = await runCli(["--", "--json", "README.md"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).classification, "review-only");
});

test("rejects invalid options, repository-external paths, and mixed base mode", async () => {
  for (const args of [
    ["--unknown"],
    ["../outside.mjs"],
    ["--base", "HEAD", "README.md"],
    ["--base"],
  ]) {
    const result = await runCli(args);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
  }
});

test("rejects nonexistent explicit paths with exit 2 and defaults unknown files to standard", async () => {
  const root = await createGitRepo();
  await mkdir(path.join(root, "docs"));
  await writeFile(path.join(root, "notes.txt"), "not covered\n");
  const missing = await runCli(["missing.mjs"], { cwd: root });
  assert.equal(missing.code, 2, missing.stderr);
  const unknown = await runCli(["--json", "notes.txt"], { cwd: root });
  assert.equal(unknown.code, 0, unknown.stderr);
  assert.equal(JSON.parse(unknown.stdout).classification, "standard");
});

test("expands explicit directories deterministically and excludes ignored content", async () => {
  const root = await createGitRepo();
  await mkdir(path.join(root, "docs"));
  await mkdir(path.join(root, "docs", "node_modules"), { recursive: true });
  await writeFile(path.join(root, "docs", "b.md"), "b\n");
  await writeFile(path.join(root, "docs", "a.md"), "a\n");
  await writeFile(path.join(root, "docs", "art.svg"), "<svg/>\n");
  await writeFile(path.join(root, "docs", "custom.unknown"), "custom\n");
  await writeFile(path.join(root, ".gitignore"), "node_modules/\n");
  await writeFile(path.join(root, "docs", "node_modules", "ignored.mjs"), "ignored\n");
  const result = await runCli(["--json", "docs"], { cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).paths, ["docs/a.md", "docs/art.svg", "docs/b.md", "docs/custom.unknown"]);
  assert.equal(JSON.parse(result.stdout).classification, "standard");
});

test("includes only-untracked and mixed untracked Git scope", async () => {
  const root = await createGitRepo();
  await writeFile(path.join(root, "new.mjs"), "export const fresh = true;\n");
  let result = await runCli(["--json"], { cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).paths, ["new.mjs"]);
  await writeFile(path.join(root, "tracked.mjs"), "export const mixed = true;\n");
  result = await runCli(["--json"], { cwd: root });
  assert.deepEqual(JSON.parse(result.stdout).paths, ["new.mjs", "tracked.mjs"]);
});

test("reports missing bases and empty implicit scope as unresolved", async () => {
  const root = await createGitRepo();
  const missing = await runCli(["--base", "missing-ref"], { cwd: root });
  assert.equal(missing.code, 3, missing.stderr);
  const empty = await runCli([], { cwd: root });
  assert.equal(empty.code, 3, empty.stderr);
});

test("resolves committed, staged, unstaged, and deleted Git paths deterministically", async () => {
  const root = await createGitRepo();
  const { stdout: base } = await git(root, "rev-parse", "HEAD");
  await writeFile(path.join(root, "committed.mjs"), "export const committed = true;\n");
  await git(root, "add", "committed.mjs");
  await git(root, "commit", "-m", "head change");
  await writeFile(path.join(root, "staged.mjs"), "export const staged = true;\n");
  await git(root, "add", "staged.mjs");
  await writeFile(path.join(root, "tracked.mjs"), "export const changed = true;\n");
  await git(root, "rm", "deleted.mjs");

  const result = await runCli(["--base", base.trim(), "--json"], { cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).paths, [
    "committed.mjs",
    "deleted.mjs",
    "staged.mjs",
    "tracked.mjs",
  ]);
});

test("committed rename includes protected old path and cannot downgrade", async () => {
  const root = await createGitRepo();
  const { stdout: base } = await git(root, "rev-parse", "HEAD");
  await mkdir(path.join(root, "docs"));
  await rename(path.join(root, "package.json"), path.join(root, "docs", "package.md"));
  await git(root, "add", "-A");
  await git(root, "commit", "-m", "rename protected file");

  const result = await runCli(["--base", base.trim(), "--json"], { cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).classification, "protected");
  assert.deepEqual(JSON.parse(result.stdout).paths, ["docs/package.md", "package.json"]);
});

test("staged rename includes protected old path and cannot downgrade", async () => {
  const root = await createGitRepo();
  await mkdir(path.join(root, "docs"));
  await rename(path.join(root, "package.json"), path.join(root, "docs", "package.md"));
  await git(root, "add", "-A");

  const result = await runCli(["--json"], { cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).classification, "protected");
  assert.deepEqual(JSON.parse(result.stdout).paths, ["docs/package.md", "package.json"]);
});

test("NUL-delimited Git status preserves filenames containing newlines", () => {
  assert.deepEqual(
    parseGitNameStatus("M\0line\nbreak.mjs\0R100\0old.mjs\0new.mjs\0"),
    ["line\nbreak.mjs", "old.mjs", "new.mjs"],
  );
});

test("unreadable policy is an unresolved-scope exit 3", async () => {
  const root = await createGitRepo();
  await writeFile(path.join(root, ".agents", "engineering-policy.json"), "not json");
  const result = await runCli(["README.md"], { cwd: root });
  assert.equal(result.code, 3, result.stderr);
});
