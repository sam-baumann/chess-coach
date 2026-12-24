import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  query,
  type HookCallback,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import type { Game, ReviewEvent, ReviewMessage, ReviewSession } from "../shared/events.ts";
import { REPO_ROOT } from "./config.ts";
import { getDb } from "./db.ts";
import { PROBE_SCRIPT, scanPath, sweepStatus } from "./sweep.ts";

/**
 * The agent side of the hub.
 *
 * The skills under .claude/skills are loaded straight off the filesystem — the
 * SDK discovers them from the `project` setting source, so stockfish-local and
 * game-review drive the review here, and CLAUDE.md supplies the coaching
 * persona. Nothing is reimplemented.
 *
 * One long-lived Query per active review, driven by a push queue, so follow-up
 * turns don't re-pay process startup. The agent's own session id is persisted so
 * a server restart can `resume` rather than losing the thread.
 */

export const ALLOWED_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "Skill",
  "TodoWrite",
];

/**
 * A blunt guard against the obvious footguns; this is a local single-user app.
 *
 * It has to be a PreToolUse hook. `disallowedTools` takes tool *names*, so
 * "Bash(rm -rf *)" matches nothing; and a `canUseTool` callback is never
 * consulted here, because a bare "Bash" in `allowedTools` auto-approves the
 * whole tool first — the SDK warns about exactly this
 * (CLAUDE_SDK_CAN_USE_TOOL_SHADOWED). A hook runs regardless.
 */
const BLOCKED_COMMANDS: { pattern: RegExp; why: string }[] = [
  // Covers -r, -R, -fr, --recursive, and flags trailing the path ("rm dir -r").
  { pattern: /\brm\b(?=[^\n]*(?:\s-[a-zA-Z]*[rR]|\s--recursive\b))/, why: "recursive delete" },
  { pattern: /\bsudo\b/, why: "sudo" },
  { pattern: /\bgit\b[^\n]*\bpush\b/, why: "git push" },
];

export function blockedReason(toolName: string, input: unknown): string | null {
  if (toolName !== "Bash") return null;
  const command = (input as { command?: unknown } | null)?.command;
  if (typeof command !== "string") return null;
  for (const { pattern, why } of BLOCKED_COMMANDS) {
    if (pattern.test(command)) return why;
  }
  return null;
}

const guardBash: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return { continue: true };
  const why = blockedReason(input.tool_name, input.tool_input);
  if (!why) return { continue: true };
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Blocked by the hub: ${why} is not available in a review session.`,
    },
  };
};

/**
 * OS-level isolation for the agent, layered *under* `guardBash`.
 *
 * The hook can only pattern-match a command string, and the agent reaches for an
 * interpreter constantly — of 44 Bash calls across six recorded reviews, 24 were
 * inline `python3 -c`. `shutil.rmtree`, `urllib`, and `subprocess` all sail past
 * a regex, so the boundary has to sit below the shell rather than in front of it.
 * bubblewrap enforces these rules on every child process regardless of what the
 * model actually ran.
 *
 * Delivered through `settings` rather than the sibling `sandbox` option so it
 * lands in the flag-settings layer. `strictAllowlist` is ignored in project
 * scope, and that key is the difference between denying an unknown host and
 * prompting a user who isn't there.
 */

/**
 * Paths no tool may read. One list, because `Read(...)` deny rules are merged
 * into the sandbox's own `denyRead`: a single entry here covers both Bash and
 * the Read/Edit/Write tools, which never enter the sandbox at all. Two parallel
 * lists would drift, and a path present in only one fails open on the other route.
 *
 * The list is required because sandbox reads default to the *whole machine* —
 * only writes are scoped to cwd. Without it `cat ~/.ssh/id_ed25519` succeeds
 * inside the sandbox.
 */
function deniedReads(home: string): string[] {
  return [
    `${home}/.ssh`,
    // A sibling of ~/.claude, not a child: a rule on `.claude/**` misses it, and
    // it holds 80KB of account and session state.
    `${home}/.claude.json`,
    `${home}/.claude`,
    `${home}/.config/gh`,
    `${home}/.config/gcloud`,
    `${home}/.codex`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/.docker`,
    `${home}/.kube`,
    `${home}/.netrc`,
    `${home}/.git-credentials`,
    `${home}/.npmrc`,
    `${home}/.bash_history`,
  ];
}

/**
 * Paths no tool may write. Bash is already confined to cwd by the sandbox, and
 * the sandbox's own protected paths cover `.claude/settings*` and `.claude/skills`
 * even inside cwd — but Edit and Write bypass the sandbox entirely, so the
 * config and the code that loads it need denying explicitly. Without this the
 * agent can edit its own sandbox settings, or a skill, and the change takes
 * effect on the next server restart.
 */
function deniedWrites(home: string): string[] {
  return [
    `${REPO_ROOT}/src`,
    `${REPO_ROOT}/.claude`,
    // Bash can't reach these (writes are scoped to cwd), but Write can, and a
    // line appended to a shell profile is code execution on the host at next login.
    `${home}/.bashrc`,
    `${home}/.bash_profile`,
    `${home}/.profile`,
    `${home}/.zshrc`,
    `${home}/.config/autostart`,
    `${home}/.local/bin`,
  ];
}

/** uv honours these before falling back to ~/.cache/uv; a mismatch fails every sweep. */
function uvCacheDir(): string {
  const explicit = process.env.UV_CACHE_DIR;
  if (explicit) return explicit;
  const xdg = process.env.XDG_CACHE_HOME;
  return xdg ? join(xdg, "uv") : "~/.cache/uv";
}

/**
 * Permission rules spell an absolute path as `//path`, i.e. the `//` prefix
 * followed by the path *without* its own leading slash. Concatenating `//` onto
 * an already-absolute path yields `///home/...`, which matches nothing and so
 * fails open — the one direction a malformed rule must never fail.
 */
function absoluteRule(tool: "Read" | "Edit", path: string): string {
  return `${tool}(//${path.replace(/^\/+/, "")})`;
}

export function agentSettings(): Settings {
  const home = homedir();
  // Written as a glob rather than the bare path: the sandbox skips a read-deny
  // entry whose file does not exist at startup, and settings.local.json is absent
  // until the user adds their token.
  const localSettings = `${REPO_ROOT}/.claude/settings*.json`;

  return {
    sandbox: {
      enabled: true,
      // The SDK defaults this to true when `enabled` comes in via its own option,
      // but not via `settings`. Stated outright: a hub whose sandbox silently
      // failed to start would look identical to one that never had it.
      failIfUnavailable: true,
      // Makes the CLI ignore the `dangerouslyDisableSandbox` parameter outright,
      // rather than leaving the escape hatch to be caught further down the
      // permission pipeline. Every command runs sandboxed or not at all.
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        // cwd is REPO_ROOT and is writable by default, which already covers
        // notes/game-log.md, data/sweeps, and reviews/. uv is the one thing that
        // writes outside it; with the cache read-only it dies on its own lock
        // file ("failed to open .../sdists-v9/.git: Read-only file system").
        allowWrite: [uvCacheDir()],
      },
      network: {
        // lichess.org for the public game export the coach curls directly.
        // PyPI because `uv run --with chess` re-checks the index on every run
        // even with the wheel already cached, so a sweep fails without it.
        allowedDomains: ["lichess.org", "pypi.org", "files.pythonhosted.org"],
        // Deny rather than prompt. Nothing here can answer a prompt.
        //
        // Note this gates sandboxed commands only. In-process tools are not
        // covered, which is why WebFetch is denied below rather than left to
        // this allowlist.
        strictAllowlist: true,
      },
    },
    permissions: {
      deny: [
        // A bare allowedTools entry auto-approves a whole tool before any
        // callback or scoped rule is consulted, and `strictAllowlist` explicitly
        // does not reach in-process tools — so WebFetch would be unrestricted
        // egress straight past the network allowlist. Unused in six reviews.
        "WebFetch",
        ...deniedReads(home).map((p) => absoluteRule("Read", p)),
        absoluteRule("Read", localSettings),
        ...deniedWrites(home).map((p) => absoluteRule("Edit", p)),
      ],
    },
  };
}

function hubContext(game: Game, scanRelPath: string | null): string {
  const lines = [
    "## You are running inside the Chess Improvement Hub",
    "",
    "Your output is rendered in a web chat pane beside a board and an evaluation",
    "trace, not in a terminal. Keep the coaching behaviour from CLAUDE.md exactly as",
    "it is — Socratic first, one habit rather than a list of errors, and a close with",
    "puzzle themes to practise.",
    "",
    "### This review",
    "",
    `- Game: https://lichess.org/${game.id}`,
    `- Players: ${game.white} (${game.whiteRating ?? "?"}) vs ${game.black} (${game.blackRating ?? "?"})`,
    `- Opening: ${game.opening ?? "unknown"} · ${game.speed}${game.rated ? " · rated" : " · casual"}`,
    `- Result: ${game.winner ? `${game.winner} won` : "draw"}`,
    game.userColor ? `- The user played ${game.userColor}.` : "- Which side the user played is unknown; ask.",
    "",
    "### What is already done for you",
    "",
  ];

  if (scanRelPath) {
    lines.push(
      `The pass-1 sweep is **already complete** at \`${scanRelPath}\`. Do not run`,
      "`scan_game.py` again — it takes minutes and the result is on disk. Read that",
      "file to rank and locate the critical moments, then run `probe_moments.py`",
      "against it for the moves you choose:",
      "",
      "```bash",
      `uv run --with chess python ${PROBE_SCRIPT} ${scanRelPath} --plies <n,n,n> --depth 22`,
      "```",
      "",
      "Quote evaluations from the probe, never from the depth-18 sweep.",
    );
  } else {
    lines.push(
      "No sweep has been run for this game yet. Tell the user to start one from the",
      "game list rather than running `scan_game.py` yourself — the hub runs it in the",
      "background with a progress bar.",
    );
  }

  lines.push(
    "",
    "### Putting a position on the board",
    "",
    "Two things you write can move the board beside the chat, and both are deliberate:",
    "nothing is guessed from your prose. Notation you do not tag is simply text — which",
    "is what lets you write `dxc4` and \"the d5 pawn\" in the same sentence.",
    "",
    "**A tagged move.** Write it as a markdown link whose target is",
    "`<line>:<move number>:<side>`, with `.` for White and `..` for Black:",
    "",
    "- `[14.e5](game:14:.)` — the move actually played. Clicking moves the scrubber.",
    "- `[15.Nxd4](A:15:.)` — White's 15th in the line you declared as `A`. Clicking puts",
    "  that position on the board, framed, since the game never reached it.",
    "",
    "The link text is yours — write the move the way the sentence wants it (`14... d5`,",
    "`dxc4`, `15.Nxd4!?`). It is checked against the move the tag names: if the two",
    "disagree the link is dropped and your text is left as written, so a mistagged move",
    "costs a link rather than showing a position the sentence is not about.",
    "",
    "**A FEN in backticks** is a link to that position too. Rarely needed now that every",
    "move of a line is reachable on its own.",
    "",
    "### Declaring a line",
    "",
    "Before tagging moves of a line the game did not play, declare the line, with an id:",
    "",
    "```line id=A",
    "14... d5 15.Nxd4 dxc4 16.bxc4",
    "```",
    "",
    "Then write the prose as you would anyway, tagging each move as it comes up:",
    '"the refutation is [14... d5](A:14:..), and after [15.Nxd4](A:15:.) [dxc4](A:15:..)',
    '[16.bxc4](A:16:.) the centre has gone."',
    "",
    "- **Paste the moves from the engine.** `probe_moments.py` prints its lines in exactly",
    "  this format — `14...d5 15.Nxd4 dxc4 16.bxc4 Bd7 17.Re3` — so copy the PV rather",
    "  than retyping it. A declared line should be one the engine gave you.",
    "- **A line lasts until your next tool call or the end of your reply.** Text on",
    "  either side of a tool call is shown as separate messages, and tags only see blocks",
    "  in their own. When you come back to a line, declare it again — the same id is",
    "  fine. That includes the parent of a `from=` continuation.",
    "- The reader never sees the block. It exists so the board can replay the line.",
    "- The first move needs its number and dots; the moves after it may be bare.",
    "- Moves only — no evaluations, no words. One bad token drops the whole block, and",
    "  then every tag into it stops resolving.",
    "- A line continuing another: declare the first with the info string `line id=A`, the",
    "  continuation with `line id=B from=A@Bxd4`, and only the moves after that branch.",
    "  Number them on from the branch: a number that disagrees with it drops the block.",
    "- Up to 24 half-moves per line.",
    "",
    "A move the game did play needs no block, only the `game` tag. Untagged notation —",
    "and phrases like \"around move 13\" — put nothing on the board.",
    "",
    "### Formatting",
    "",
    "The chat renders a deliberately small subset of markdown: headings, bullet and",
    "numbered lists, blockquotes, rules, bold, italic, links, and code. **Do not write",
    "markdown tables** — there is no table renderer, so a table arrives as a wall of",
    "raw pipes. When you would reach for one, write a bulleted list instead, one bullet",
    "per row, with the columns as a bolded lead-in and prose after it.",
    "",
    "### Finishing",
    "",
    "Write the entry to `notes/game-log.md` before you call the review done, in the",
    "exact six-line format its header prescribes, at the **top** of the entries",
    "section — the file is newest-first, as its own marker comment says. The hub",
    "reparses that file on write, so the trends view picks the entry up immediately.",
    "",
    "If the user asks for a page to keep, use the `game-review` skill but write the",
    "file to `reviews/<name>.html` — the Artifact tool is not available here. The hub",
    "serves that directory at `/reviews/<name>.html`.",
  );

  return lines.join("\n");
}

interface LiveSession {
  id: string;
  /** Needed to notice a sweep that finished after the prompt was built. */
  gameId: string;
  /** True once the agent has been told the sweep is available. */
  sweepAnnounced: boolean;
  q: Query;
  push: (text: string) => void;
  /** Ends the push generator; without it the iterator parks on a promise forever. */
  closeQueue: () => void;
  bus: EventEmitter;
  agentSessionId: string | null;
  /**
   * The API message id of the turn currently streaming. `stream_event` carries a
   * fresh uuid per event, so it cannot identify the message a delta belongs to;
   * only `message_start` names it, and the final `assistant` message repeats it.
   */
  streamMessageId: string | null;
  /**
   * Stream indexes of this message's text blocks, in order, and how many the
   * `assistant` messages have consumed. The CLI splits one API message into one
   * `assistant` message per content block, each holding a single block — so the
   * array position there is always 0 and cannot be used to match the deltas.
   */
  textBlockIndexes: number[];
  textBlockCursor: number;
  /** Monotonic id source for text blocks that no stream event accounted for. */
  unmatchedBlockSeq: number;
}

const live = new Map<string, LiveSession>();

/**
 * Buses outlive the agent query deliberately. A query ends on any SDK error or
 * agent exit, but the browser's EventSource stays open — if the next turn built
 * a fresh emitter, the reattached agent would talk to nobody and the chat would
 * sit on "thinking…" until a reload.
 */
const buses = new Map<string, EventEmitter>();

function busFor(sessionId: string): EventEmitter {
  const existing = buses.get(sessionId);
  if (existing) return existing;
  const bus = new EventEmitter();
  // Many browser tabs plus the abort listener; the default cap of 10 is low.
  bus.setMaxListeners(50);
  buses.set(sessionId, bus);
  return bus;
}

/** An async iterable the HTTP layer can push user turns into. */
function messageQueue(): {
  iterable: AsyncIterable<SDKUserMessage>;
  push: (text: string) => void;
  close: () => void;
} {
  const pending: SDKUserMessage[] = [];
  let notify: (() => void) | null = null;
  let closed = false;

  const wake = () => {
    notify?.();
    notify = null;
  };

  return {
    push(text: string) {
      pending.push({
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
        session_id: "",
      } as SDKUserMessage);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        while (!closed) {
          if (pending.length === 0) {
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
            continue;
          }
          yield pending.shift()!;
        }
      },
    },
  };
}

/**
 * Turn the SDK's ~35-member message union into the handful of events the browser
 * renders. Tool events matter as much as text here: without them the chat is a
 * dead spinner during a two-minute engine probe.
 */
function toReviewEvents(msg: SDKMessage, session: LiveSession): ReviewEvent[] {
  const events: ReviewEvent[] = [];

  if (msg.type === "system" && msg.subtype === "init") {
    session.agentSessionId = msg.session_id;
    getDb()
      .prepare("UPDATE review_sessions SET agent_session_id = ? WHERE id = ?")
      .run(msg.session_id, session.id);
    events.push({
      type: "session",
      sessionId: session.id,
      agentSessionId: msg.session_id,
      skills: msg.skills ?? [],
    });
    return events;
  }

  if (msg.type === "stream_event") {
    const ev = msg.event;
    if (ev.type === "message_start") {
      session.streamMessageId = ev.message.id;
      session.textBlockIndexes = [];
      session.textBlockCursor = 0;
      return events;
    }
    if (ev.type === "content_block_start" && ev.content_block.type === "text") {
      session.textBlockIndexes.push(ev.index);
    }
    // Keyed by the API message id, not msg.uuid: every stream_event has its own
    // uuid, so uuid-keyed deltas would each open a new bubble and the final
    // assistant_text could never supersede them.
    const blockId = `${session.streamMessageId ?? msg.session_id}:${"index" in ev ? ev.index : 0}`;
    if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
      events.push({ type: "assistant_delta", blockId, text: ev.delta.text });
    }
    if (ev.type === "content_block_start" && ev.content_block.type === "thinking") {
      events.push({ type: "thinking", blockId });
    }
    return events;
  }

  if (msg.type === "assistant") {
    const sameMessage = msg.message.id === session.streamMessageId;
    for (const block of msg.message.content) {
      if (block.type === "text") {
        // Resolve the block's *stream* index, so the complete text replaces the
        // deltas in place instead of appending a duplicate bubble. The cursor
        // advances for every text block, empty ones included — content_block_start
        // recorded those too, and skipping them here would shift each later block
        // onto the wrong index.
        // The fallback cannot be `i`: the CLI sends one block per assistant
        // message, so `i` is always 0 and every block of an unmatched message
        // would collapse onto the same id — and the reducer *replaces* on a
        // match, so a multi-paragraph reply would render as its last paragraph.
        const mapped = sameMessage ? session.textBlockIndexes[session.textBlockCursor++] : undefined;
        const streamIndex = mapped ?? `u${session.unmatchedBlockSeq++}`;
        if (block.text.trim()) {
          events.push({
            type: "assistant_text",
            blockId: `${msg.message.id}:${streamIndex}`,
            text: block.text,
          });
          appendMessage(session.id, "assistant", block.text);
        }
      }
      if (block.type === "tool_use") {
        events.push({
          type: "tool_start",
          toolUseId: block.id,
          name: block.name,
          summary: summariseTool(block.name, block.input),
        });
      }
    }
    return events;
  }

  if (msg.type === "user") {
    const content = msg.message.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === "object" && block !== null && "type" in block && block.type === "tool_result") {
          const r = block as { tool_use_id: string; is_error?: boolean };
          events.push({ type: "tool_end", toolUseId: r.tool_use_id, isError: Boolean(r.is_error) });
        }
      }
    }
    return events;
  }

  if (msg.type === "result") {
    if (msg.subtype === "success") {
      events.push({ type: "turn_done", costUsd: msg.total_cost_usd ?? null });
    } else {
      events.push({ type: "error", message: `Agent stopped: ${msg.subtype}` });
    }
    return events;
  }

  return events;
}

/** A one-line, human-readable "what is it doing right now" for the chat pane. */
function summariseTool(name: string, input: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  if (name === "Bash" && typeof inp.command === "string") {
    const cmd = inp.command;
    if (cmd.includes("probe_moments.py")) {
      const plies = /--plies\s+(\S+)/.exec(cmd)?.[1];
      const depth = /--depth\s+(\d+)/.exec(cmd)?.[1];
      return plies
        ? `probing ${plies.split(",").length} moment(s) at depth ${depth ?? "22"}`
        : "probing the worst moves at depth";
    }
    if (cmd.includes("scan_game.py")) return "sweeping the whole game";
    if (cmd.includes("stockfish")) return "asking the engine";
    return typeof inp.description === "string" ? inp.description : cmd.slice(0, 80);
  }
  if (name === "Read" && typeof inp.file_path === "string") {
    return `reading ${relative(REPO_ROOT, inp.file_path)}`;
  }
  if ((name === "Edit" || name === "Write") && typeof inp.file_path === "string") {
    return `writing ${relative(REPO_ROOT, inp.file_path)}`;
  }
  if (name === "Skill" && typeof inp.skill === "string") return `using the ${inp.skill} skill`;
  return name;
}

function appendMessage(sessionId: string, role: "user" | "assistant", content: string): void {
  getDb()
    .prepare("INSERT INTO review_messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)")
    .run(sessionId, role, content, Date.now());
}

export function createSession(game: Game): ReviewSession {
  const id = randomUUID();
  const createdAt = Date.now();
  getDb()
    .prepare("INSERT INTO review_sessions (id, game_id, agent_session_id, title, created_at) VALUES (?, ?, NULL, ?, ?)")
    .run(id, game.id, `${game.white} vs ${game.black}`, createdAt);
  return {
    id,
    gameId: game.id,
    agentSessionId: null,
    title: `${game.white} vs ${game.black}`,
    createdAt,
    messages: [],
  };
}

export function getSession(id: string): ReviewSession | null {
  const row = getDb()
    .prepare("SELECT id, game_id, agent_session_id, title, created_at FROM review_sessions WHERE id = ?")
    .get(id) as Record<string, string | number | null> | undefined;
  if (!row) return null;
  const messages = getDb()
    .prepare("SELECT id, role, content, created_at FROM review_messages WHERE session_id = ? ORDER BY id")
    .all(id) as Record<string, string | number>[];
  return {
    id: row.id as string,
    gameId: row.game_id as string,
    agentSessionId: row.agent_session_id as string | null,
    title: row.title as string | null,
    createdAt: row.created_at as number,
    messages: messages.map((m) => ({
      id: m.id as number,
      role: m.role as ReviewMessage["role"],
      content: m.content as string,
      createdAt: m.created_at as number,
    })),
  };
}

export function listSessionsForGame(gameId: string): ReviewSession[] {
  const rows = getDb()
    .prepare("SELECT id FROM review_sessions WHERE game_id = ? ORDER BY created_at DESC")
    .all(gameId) as { id: string }[];
  return rows.map((r) => getSession(r.id)!).filter(Boolean);
}

/** Subscribe to a review's event stream, starting the agent process on first use. */
export function attach(sessionId: string, game: Game): EventEmitter {
  const bus = busFor(sessionId);
  if (live.has(sessionId)) return bus;

  const stored = getSession(sessionId);
  const queue = messageQueue();

  // The file exists from the moment the sweep *starts* (and survives a failure),
  // so its presence is not completion. Telling the agent a running sweep is done
  // has it parse a truncated file.
  const scan = scanPath(game.id);
  const scanRel =
    sweepStatus(game.id)?.status === "done" && existsSync(scan) ? relative(REPO_ROOT, scan) : null;

  const q = query({
    prompt: queue.iterable,
    options: {
      cwd: REPO_ROOT,
      // Required for skill discovery — an empty array turns off .claude/skills
      // and CLAUDE.md, which is the entire point of running the agent here.
      settingSources: ["user", "project"],
      skills: "all",
      // Pinned rather than left to the SDK default: a review is a judgment task
      // — finding the one habit behind five errors, not summarising an engine
      // dump. Override with HUB_MODEL if you want to trade quality for cost.
      model: process.env.HUB_MODEL ?? "claude-opus-5-6",
      permissionMode: "dontAsk",
      allowedTools: ALLOWED_TOOLS,
      settings: agentSettings(),
      // Kept, and load-bearing: cwd is writable by design, so `rm -rf notes/`
      // is permitted by the sandbox and blocked only here. That makes the hook
      // the sole guard on notes/game-log.md — gitignored, unrecoverable, and the
      // one file whose loss the user would actually feel. It is also the weaker
      // layer there, since the same delete via `python3 -c` walks straight past it.
      hooks: { PreToolUse: [{ hooks: [guardBash] }] },
      includePartialMessages: true,
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: hubContext(game, scanRel),
      },
      ...(stored?.agentSessionId ? { resume: stored.agentSessionId } : {}),
      stderr: (data) => console.error("[agent]", data.trimEnd()),
    },
  });

  const session: LiveSession = {
    id: sessionId,
    gameId: game.id,
    // A resumed session keeps the system prompt it was first given, so whatever
    // hubContext() says now never reaches it. Announce the sweep on its next turn.
    sweepAnnounced: scanRel !== null && !stored?.agentSessionId,
    q,
    push: queue.push,
    closeQueue: queue.close,
    bus,
    agentSessionId: stored?.agentSessionId ?? null,
    streamMessageId: null,
    textBlockIndexes: [],
    textBlockCursor: 0,
    unmatchedBlockSeq: 0,
  };
  live.set(sessionId, session);

  void (async () => {
    try {
      for await (const msg of q) {
        for (const ev of toReviewEvents(msg, session)) bus.emit("event", ev);
      }
    } catch (err) {
      bus.emit("event", {
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      } satisfies ReviewEvent);
    } finally {
      // Only if this loop still owns the slot: closeSession() may already have
      // cleared it and a reconnect registered a newer session, which an
      // unconditional delete would drop — leaving two agents on one review.
      if (live.get(sessionId) === session) live.delete(sessionId);
    }
  })();

  return bus;
}

export function sendUserTurn(sessionId: string, game: Game, text: string): void {
  attach(sessionId, game); // no-op if the agent is already running
  appendMessage(sessionId, "user", text);

  const s = live.get(sessionId);
  if (!s) return;

  // Only the SSE route's close handler schedules teardown. A client that posts
  // without ever opening the stream (EventSource blocked, or a non-browser
  // caller) would otherwise leave the agent resident for the server's lifetime.
  if ((buses.get(sessionId)?.listenerCount("event") ?? 0) === 0) scheduleClose(sessionId);

  // The system prompt is fixed at attach() time, so a session opened before or
  // during a sweep is stuck being told no sweep exists. Correct it on the next
  // turn rather than pushing an unprompted one, which would spend a turn the
  // user didn't ask for. Only the user's own text is persisted as their message.
  let prefix = "";
  if (!s.sweepAnnounced && sweepStatus(s.gameId)?.status === "done") {
    const rel = relative(REPO_ROOT, scanPath(s.gameId));
    prefix =
      `[hub] The pass-1 sweep for this game is complete, whatever the setup notes say. ` +
      `It is on disk at \`${rel}\` — read it to locate the critical moments, and run ` +
      `probe_moments.py against it rather than scan_game.py.\n\n`;
    s.sweepAnnounced = true;
  }
  s.push(prefix + text);
}

/**
 * Closing on the last disconnect is right, but doing it *immediately* aborts the
 * agent mid-turn on a page navigation or a transient drop — and nothing re-sends
 * the pending question, so from the user's side it simply never gets answered.
 * The grace window lets a reconnect cancel the close.
 */
const CLOSE_GRACE_MS = 30_000;
const closeTimers = new Map<string, NodeJS.Timeout>();

export function cancelScheduledClose(sessionId: string): void {
  const t = closeTimers.get(sessionId);
  if (!t) return;
  clearTimeout(t);
  closeTimers.delete(sessionId);
}

export function scheduleClose(sessionId: string): void {
  cancelScheduledClose(sessionId);
  const timer = setTimeout(() => {
    closeTimers.delete(sessionId);
    // Re-check: a viewer may have come back during the window.
    if ((buses.get(sessionId)?.listenerCount("event") ?? 0) === 0) closeSession(sessionId);
  }, CLOSE_GRACE_MS);
  timer.unref?.();
  closeTimers.set(sessionId, timer);
}

export function closeSession(sessionId: string): void {
  cancelScheduledClose(sessionId);
  const s = live.get(sessionId);
  if (s) {
    s.closeQueue();
    s.q.close();
    live.delete(sessionId);
  }
  // The last viewer has gone, so the bus has no reason to outlive the query.
  buses.delete(sessionId);
}

export function closeAllSessions(): void {
  for (const id of [...live.keys()]) closeSession(id);
}
