import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ALLOWED_TOOLS, agentEnv, agentSettings } from "./agent.ts";
import {
  AGENT_UV_CACHE,
  AGENT_WORKSPACE,
  GAME_LOG_TEMPLATE_PATH,
  REPO_ROOT,
  ensureAgentWorkspace,
} from "./config.ts";

/**
 * The sandbox is the only real boundary around the agent's Bash commands, and
 * every key here is load-bearing: drop one and the config still looks plausible
 * while quietly permitting what it was added to stop. These assert shape rather
 * than behaviour, because bubblewrap enforces the behaviour and a review session
 * takes minutes to run.
 */

const HOME = homedir();
const fs = () => agentSettings().sandbox?.filesystem ?? {};

/** Whether a path is one of `dirs` or beneath one. `/x/.sshfoo` is not under `/x/.ssh`. */
const within = (path: string, dirs: string[] = []) =>
  dirs.some((dir) => path === dir || path.startsWith(`${dir}/`));

test("the matcher recognises a gap rather than passing everything", () => {
  assert.ok(within("/home/x/.ssh/id_ed25519", ["/home/x/.ssh"]));
  assert.ok(!within("/home/x/.sshfoo", ["/home/x/.ssh"]));
  assert.ok(!within("/home/x", ["/home/x/.ssh"]));
});

test("the sandbox is on, and cannot silently fail open", () => {
  const { sandbox } = agentSettings();
  assert.equal(sandbox?.enabled, true);
  // A sandbox that failed to start must stop the review, not run it unprotected.
  assert.equal(sandbox?.failIfUnavailable, true);
  // Makes the CLI ignore `dangerouslyDisableSandbox` rather than leaving the
  // escape hatch to the permission pipeline.
  assert.equal(sandbox?.allowUnsandboxedCommands, false);
});

test("network is a strict allowlist covering exactly what a review needs", () => {
  const net = agentSettings().sandbox?.network;
  // Unknown hosts are denied, not prompted: nothing here can answer a prompt.
  assert.equal(net?.strictAllowlist, true);
  // `uv run --with chess` re-checks the index even with the wheel cached, so a
  // sweep fails outright without PyPI reachable.
  assert.deepEqual(net?.allowedDomains, ["lichess.org", "pypi.org", "files.pythonhosted.org"]);
});

test("in-process tools are approved by path, never outright", () => {
  // They don't enter the sandbox, so a bare name approves the whole machine.
  for (const tool of ["Read", "Glob", "Grep", "Edit", "Write", "WebFetch", "WebSearch"]) {
    assert.ok(!ALLOWED_TOOLS.includes(tool), `${tool} must not be approved outright`);
  }
  const deny = agentSettings().permissions?.deny ?? [];
  assert.ok(deny.includes("WebFetch") && deny.includes("WebSearch"));
  for (const rule of ALLOWED_TOOLS.filter((r) => r.startsWith("Edit"))) {
    assert.match(rule, /\/(notes|reviews)\/\*\*\)$/, `${rule} is wider than notes or reviews`);
  }
});

test("home and other drives are closed, and only the review's own files reopened", () => {
  const { denyRead, allowRead } = fs();
  for (const path of [
    `${HOME}/.ssh/id_ed25519`,
    `${HOME}/.zsh_history`,
    `${HOME}/.claude/.credentials.json`,
    `${HOME}/.local/share/uv/credentials/x`,
    `${HOME}/some-other-project/.env`,
    "/mnt/backup/home/.ssh/id_ed25519",
    "/Volumes/Backup/home/.ssh/id_ed25519",
    `${REPO_ROOT}/.env`,
    `${REPO_ROOT}/.claude/settings.local.json`,
    `${REPO_ROOT}/.claude/worktrees/x/.claude/settings.local.json`,
    `${REPO_ROOT}/data/hub.db`,
  ]) {
    assert.ok(within(path, denyRead), `${path} is not closed`);
    assert.ok(!within(path, allowRead), `${path} is reopened`);
  }
  assert.ok(within(`${REPO_ROOT}/CLAUDE.md`, allowRead));
});

test("commands cannot write to anything the server or another project runs", () => {
  const writable = [AGENT_WORKSPACE, ...(fs().allowWrite ?? [])];
  for (const path of [
    `${REPO_ROOT}/src/server/agent.ts`,
    // Files that don't exist yet count: vite and uv would pick these up.
    `${REPO_ROOT}/vite.config.js`,
    `${REPO_ROOT}/.venv/bin/python`,
    `${REPO_ROOT}/node_modules/fastify/fastify.js`,
    `${REPO_ROOT}/.claude/skills/stockfish-local/scripts/scan_game.py`,
    `${REPO_ROOT}/data/hub.db`,
    `${HOME}/.cache/uv/archive-v0/x`,
    `${HOME}/.zshrc`,
  ]) {
    assert.ok(!within(path, writable), `${path} is writable`);
  }
  assert.ok(within(`${REPO_ROOT}/notes/game-log.md`, writable));
  assert.ok(within(`${REPO_ROOT}/reviews/game.html`, writable));
  assert.ok(within(GAME_LOG_TEMPLATE_PATH, fs().denyWrite), "the server copies this into place");
  // Its own settings, which would load in the next session.
  assert.ok(within(`${AGENT_WORKSPACE}/.claude/settings.json`, fs().denyWrite));
});

test("the Lichess token is out of reach by file and by environment", () => {
  // A glob, because the sandbox skips a read-deny entry whose file does not
  // exist yet, and this one is absent until the user adds a token.
  const deny = agentSettings().permissions?.deny ?? [];
  assert.ok(deny.includes(`Read(/${REPO_ROOT}/.claude/settings*.json)`));

  const before = { ...process.env };
  try {
    process.env.LICHESS_API_TOKEN = "lip_x";
    process.env.ANTHROPIC_API_KEY = "sk-x";
    process.env.GH_PAT = "x";
    process.env["BASH_FUNC_which%%"] = "() { :; }";
    assert.equal(agentEnv().LICHESS_API_TOKEN, undefined);
    // The agent process signs in with this one, so it is hidden from commands only.
    assert.equal(agentEnv().ANTHROPIC_API_KEY, "sk-x");
    const hidden = agentSettings().sandbox?.credentials?.envVars?.map((v) => v.name) ?? [];
    assert.ok(hidden.includes("ANTHROPIC_API_KEY") && hidden.includes("GH_PAT"));
    assert.ok(!hidden.includes("PATH"));
    assert.ok(!hidden.includes("BASH_FUNC_which%%") && !("BASH_FUNC_which%%" in agentEnv()));
  } finally {
    process.env = before;
  }
});

test("the agent's package cache is its own", () => {
  assert.equal(agentEnv().UV_CACHE_DIR, AGENT_UV_CACHE);
});

test("every path rule is absolute", () => {
  // Permission rules take `//` for absolute; a single `/` resolves relative to
  // the settings root and silently matches nothing, which fails open.
  for (const rule of [...ALLOWED_TOOLS, ...(agentSettings().permissions?.deny ?? [])]) {
    if (!rule.includes("(")) continue; // bare names like "WebFetch"
    assert.match(rule, /^(Read|Edit)\(\/\/[^/]/, `${rule} is not an absolute rule`);
  }
});

test("rebuilding the workspace replaces a planted entry and spares what it links to", () => {
  ensureAgentWorkspace();
  const link = join(AGENT_WORKSPACE, "specs");
  rmSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "planted"), "x");
  ensureAgentWorkspace();
  assert.equal(readlinkSync(link), join(REPO_ROOT, "specs"));
  assert.ok(!existsSync(join(REPO_ROOT, "specs", "planted")));
  assert.ok(readFileSync(join(link, "uci_spec.md")).length > 0);
});
