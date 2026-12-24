import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Game, ReviewSession } from "@shared/events.ts";
import { api, streamSweeps } from "../api.ts";
import { plyLabel } from "../ply.ts";
import { Board } from "./Board.tsx";
import { ChatPane } from "./ChatPane.tsx";
import { EvalTrace } from "./EvalTrace.tsx";
import { useVisibleHeight } from "../viewport.ts";

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

/**
 * What the board says while it is off the game. A step part-way down a line has
 * to name both — the move on the board and the line it only exists inside — or
 * the caption claims a position the notation alone cannot produce.
 */
function captionFor(off: { line: string | null; move: string | null }): string {
  if (!off.line) return "A position from the chat, not played in the game";
  if (off.move && off.move !== off.line) return `${off.move} in ${off.line} — not played in the game`;
  return `${off.line} — not played in the game`;
}

/**
 * The squares a move left and arrived on, for the board to mark. Castling marks
 * the king's two; a position quoted as a FEN came from no particular move.
 */
function squaresOf(uci: string | undefined): string[] {
  return uci ? [uci.slice(0, 2), uci.slice(2, 4)] : [];
}

/** The scan rows the review reads — a subset of what scan_game.py writes. */
type Row = { ply: number; uci: string; fen_after: string; wcp_after: number; eval_before: number };

/** One half-move of a replayed line. */
type Step = { label: string; fen: string; uci: string };

export function ReviewView({ gameId, onBack }: { gameId: string; onBack: () => void }) {
  const [game, setGame] = useState<Game | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [ply, setPly] = useState(0);
  const [session, setSession] = useState<ReviewSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sweepProgress, setSweepProgress] = useState<number | null>(null);
  /**
   * A position from the chat that the game never reached, or null for the game.
   * `line` is the notation it came from when the coach wrote one, which is what
   * the board is captioned with — "10.a3" says more than "a position". `move`
   * names the half-move of that line actually on the board, which is only the
   * whole line when the line is one move long.
   */
  const [offGame, setOffGame] = useState<{
    fen: string;
    line: string | null;
    move: string | null;
    uci?: string;
    /** The whole line and where in it the board is, for stepping along it. */
    steps?: Step[];
    at?: number;
  } | null>(null);
  /** Phone only: the board enlarged, and the evaluation trace opened. */
  const [bigBoard, setBigBoard] = useState(false);
  const [showEval, setShowEval] = useState(false);
  const short = useVisibleHeight();

  const load = useMemo(
    () => async () => {
      const r = await api.game(gameId);
      setGame(r.game);
      setRows(r.scan?.rows ?? []);
      setSession(r.sessions[0] ?? null);
    },
    [gameId],
  );

  const fens = useMemo(
    () => (rows.length ? [START_FEN, ...rows.map((row) => row.fen_after)] : []),
    [rows],
  );

  /** Counts board moves, so a slow variation reply can tell it has been overtaken. */
  const boardMoves = useRef(0);

  /**
   * Moving through the real game is also how you leave a position that isn't in
   * it. The board is the only thing that can be showing a what-if, so the arrows,
   * the slider and a position link in the chat all mean "back to the game" —
   * otherwise the way out would be a control the user has to notice first.
   */
  const toPly = useCallback((next: number) => {
    boardMoves.current++;
    setOffGame(null);
    setPly(next);
  }, []);

  const showFen = useCallback((fen: string) => {
    boardMoves.current++;
    setOffGame({ fen, line: null, move: null });
  }, []);

  /**
   * Stacked on a phone, the transcript sits below the board: a position link in
   * the chat changes a board that is off screen, which reads as a dead tap. Only
   * the chat's own jumps do this — the arrows and slider live beside the board.
   */
  const boardRef = useRef<HTMLDivElement>(null);
  const revealBoard = useCallback(() => {
    if (window.matchMedia("(max-width: 900px)").matches) {
      boardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, []);

  /**
   * The same, for a what-if the coach wrote as notation rather than as a FEN.
   * Only the server can turn "10.a3" into a position — it replays the moves
   * against the real game — so unlike showFen this one is a round trip, and the
   * answers are cached by line: the coach names the same alternative several
   * times in a review, every step of a declared line is the same replay, and
   * each fetch spawns a Python process.
   */
  const lineCache = useRef(new Map<string, Step[]>());
  const showLine = useCallback(
    (line: string, step: number) => {
      const mine = ++boardMoves.current;
      // On the tap, not on the reply: the reply can be seconds away, and by then
      // the reader may be typing in the composer this would scroll off screen.
      revealBoard();
      setError(null);
      const show = (steps: Step[]) => {
        const at = steps[step];
        // A line whose steps ran out is the coach declaring more half-moves than
        // replay_line.py keeps; say so rather than showing a neighbouring
        // position as if it were the one named.
        if (!at) {
          setError(`Couldn't show move ${step + 1} of ${line}: the line replays ${steps.length} move(s).`);
          return;
        }
        setOffGame({ fen: at.fen, line, move: at.label, uci: at.uci, steps, at: step });
      };

      const cached = lineCache.current.get(line);
      if (cached) {
        show(cached);
        return;
      }
      void api
        .variation(gameId, line)
        .then((r) => {
          lineCache.current.set(line, r.steps);
          if (mine === boardMoves.current) show(r.steps);
        })
        // Surfaced rather than swallowed: the usual cause is notation that isn't
        // legal in the position it names, and a click that does nothing is the
        // bug this feature exists to fix.
        .catch((e: Error) => {
          if (mine === boardMoves.current) setError(`Couldn't show ${line}: ${e.message}`);
        });
    },
    [gameId, revealBoard],
  );

  const stepLine = (to: number) => {
    const step = offGame?.steps?.[to];
    if (!step) return;
    boardMoves.current++;
    setOffGame({ ...offGame, fen: step.fen, move: step.label, uci: step.uci, at: to });
  };

  const chatJump = useCallback(
    (next: number) => {
      toPly(next);
      revealBoard();
    },
    [toPly, revealBoard],
  );
  const chatFen = useCallback(
    (fen: string) => {
      showFen(fen);
      revealBoard();
    },
    [showFen, revealBoard],
  );

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  // A sweep started from the games list may still be running when the review is
  // opened; reload the positions once it lands.
  useEffect(() => {
    return streamSweeps((e) => {
      if (!("gameId" in e) || e.gameId !== gameId) return;
      if (e.type === "sweep_progress") setSweepProgress(e.progress);
      if (e.type === "sweep_done") {
        setSweepProgress(null);
        // Caught: these reloads fire exactly when a server restart is likely, and
        // an unhandled rejection would leave the pre-sweep card on screen for a
        // game that just finished, with nothing telling the user to reload.
        void load().catch((err: Error) => setError(err.message));
      }
      if (e.type === "sweep_failed") {
        setSweepProgress(null);
        setError(e.error);
        // Reload too: `running` falls back to game.sweep.progress, so without a
        // refresh the panel keeps showing a frozen bar at the last percentage
        // and the retry button stays unreachable.
        void load().catch(() => {
          /* the sweep error above is the more useful message */
        });
      }
    });
  }, [gameId, load]);

  async function startReview() {
    setError(null);
    try {
      const r = await api.createReview(gameId);
      setSession(r.session);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (!game) return <p className="muted">{error ?? "Loading…"}</p>;

  // A sweep already running when this view opened emits nothing until its next
  // progress tick, so fall back to the status the server returned with the game —
  // otherwise the panel claims "No engine sweep yet" while one is underway.
  const running =
    sweepProgress ?? (game.sweep?.status === "running" ? game.sweep.progress : null);

  // Keyed on the scan actually being there, not on the last run's status. A failed
  // re-sweep leaves the *previous* scan intact on disk (sweep.ts writes to a
  // .partial file and renames only on success) — gating on status === "done"
  // would hide a board and trace the server is still happily serving.
  const swept = fens.length > 1;
  const moves = game.moves.split(" ").filter(Boolean);
  const currentFen = fens[ply] ?? START_FEN;

  // On a phone the board stays put and only the chat scrolls. Not before there is
  // a chat, or while the sweep panel needs the room: that page just scrolls.
  const pinned = swept && session !== null;
  const lineAt = offGame?.at ?? 0;
  const lineEnd = (offGame?.steps?.length ?? 1) - 1;

  const boardFen = offGame?.fen ?? currentFen;
  const lastMove = squaresOf(offGame ? offGame.uci : rows[ply - 1]?.uci);

  // Ply 0 is the starting position, which has no row of its own; row 1's
  // eval_before is that position, and it is already White's point of view
  // because White is the mover there.
  const wcp = !rows.length ? null : ply <= 0 ? rows[0].eval_before : (rows[ply - 1]?.wcp_after ?? null);

  return (
    <section
      className={["review-page", pinned && "pinned", short && "short", bigBoard && "big-board", showEval && "show-eval"]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="toolbar">
        <button className="btn ghost" onClick={onBack}>
          ← games
        </button>
        <strong>
          {game.white} vs {game.black}
        </strong>
        <span className="muted">
          {game.opening ?? "unknown opening"} · {game.speed} ·{" "}
          {game.winner ? `${game.winner} won` : "draw"}
        </span>
        <a
          className="mono"
          style={{ fontSize: 12, color: "var(--accent)" }}
          href={`https://lichess.org/${game.id}`}
          target="_blank"
          rel="noreferrer"
        >
          lichess.org/{game.id}
        </a>
        <button className="btn ghost phone-only" aria-pressed={showEval} onClick={() => setShowEval((v) => !v)}>
          eval
        </button>
      </div>

      {error && <div className="card notice" style={{ marginBottom: 18 }}>{error}</div>}

      <div className="review">
        {/* The frame is the only marker that the board has left the game — no
            panel, no strip. An arrow brings it back. */}
        <div className={`board-col${offGame ? " off-game" : ""}`}>
          <div
            ref={boardRef}
            className="board-box"
            style={{ scrollMarginTop: 8 }}
            onClick={() => setBigBoard((v) => !v)}
          >
            <Board
              fen={boardFen}
              highlight={lastMove}
              caption={
                offGame
                  ? captionFor(offGame)
                  : `Position after ${ply} plies`
              }
              flip={game.userColor === "black"}
            />
          </div>

          {swept ? (
            <>
              {/* The scan below is the previous one; say so rather than letting a
                  failed re-sweep look like it succeeded. */}
              {game.sweep?.status === "failed" && (
                <p className="err" style={{ margin: "12px 0 0", fontSize: 13 }}>
                  The last sweep failed — showing the previous one.{" "}
                  <button
                    className="btn ghost"
                    onClick={() =>
                      void api
                        .startSweep(gameId, true)
                        .then(() => setSweepProgress(0))
                        .catch((e: Error) => setError(e.message))
                    }
                  >
                    retry
                  </button>
                </p>
              )}
              {/* Always the *game's* nav, variation or not — see toPly. */}
              <div className="ply-nav">
                <button className="btn ghost" onClick={() => toPly(Math.max(0, ply - 1))} disabled={ply === 0}>
                  ‹
                </button>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, fens.length - 1)}
                  value={ply}
                  onChange={(e) => toPly(Number(e.target.value))}
                  aria-label="Ply"
                />
                <button
                  className="btn ghost"
                  onClick={() => toPly(Math.min(fens.length - 1, ply + 1))}
                  disabled={ply >= fens.length - 1}
                >
                  ›
                </button>
                {/* Fixed-width in CSS — see .ply-nav .num. While the board is off
                    the game it would be naming a move that isn't on screen, so it
                    says so instead. */}
                <span
                  className="num"
                  title={
                    offGame
                      ? "The board is showing a position from the chat — an arrow returns to the game"
                      : plyLabel(ply, moves)
                  }
                >
                  {/* Eleven characters, because the box is sized for "13... Ngxf3+"
                      and anything longer ellipsises to "not in the ga…". */}
                  {offGame ? "not in game" : plyLabel(ply, moves)}
                </span>
              </div>

              {/* Phone only, in place of the nav above while the board is off the
                  game: there the board is right by the text, so walking a line is
                  worth more than the slider. */}
              {offGame && (
                <div className="line-nav phone-only">
                  <button
                    className="btn ghost"
                    aria-label="Previous move of the line"
                    onClick={() => stepLine(lineAt - 1)}
                    disabled={lineAt <= 0}
                  >
                    ‹
                  </button>
                  <span className="num">
                    {offGame.move ?? "position"}
                    {lineEnd > 0 && ` · ${lineAt + 1}/${lineEnd + 1}`}
                  </span>
                  <button
                    className="btn ghost"
                    aria-label="Next move of the line"
                    onClick={() => stepLine(lineAt + 1)}
                    disabled={lineAt >= lineEnd}
                  >
                    ›
                  </button>
                  <button className="btn ghost back" onClick={() => toPly(ply)}>
                    back to game
                  </button>
                </div>
              )}

              <div className="eval-box">
                <h2 style={{ marginTop: 26 }}>Evaluation</h2>
                {/* The number is the game's, at the current ply. The trace is the
                    game's too, so it stays put when the board shows a what-if —
                    that position has no eval, and borrowing a nearby one would be
                    worse than showing nothing. */}
                <EvalTrace gameId={gameId} ply={ply} plyCount={fens.length - 1} wcp={wcp} />
              </div>
            </>
          ) : (
            <div className="card" style={{ marginTop: 16 }}>
              {running != null ? (
                <>
                  <p className="muted" style={{ margin: "0 0 10px" }}>
                    Sweeping the game at depth {game.sweep?.depth ?? 18} — {Math.round(running * 100)}%
                  </p>
                  <div className="bar" style={{ width: "100%" }}>
                    <i style={{ width: `${Math.max(3, running * 100)}%` }} />
                  </div>
                </>
              ) : (
                <>
                  {game.sweep?.status === "failed" && (
                    <p className="err" style={{ margin: "0 0 12px", whiteSpace: "pre-wrap" }}>
                      The last sweep failed. {game.sweep.error}
                    </p>
                  )}
                  <p className="muted" style={{ margin: "0 0 12px" }}>
                    No engine sweep yet. The sweep ranks every move by centipawn loss so the
                    critical moments are found rather than guessed at — it takes a few minutes.
                  </p>
                  <button
                    className="btn"
                    onClick={() =>
                      void api
                        .startSweep(gameId, game.sweep?.status === "failed")
                        .then(() => setSweepProgress(0))
                        .catch((e: Error) => setError(e.message))
                    }
                  >
                    {game.sweep?.status === "failed" ? "retry the sweep" : "run the sweep"}
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="chat-col">
          {session ? (
            <ChatPane
              session={session}
              moves={moves}
              fens={fens}
              onJump={chatJump}
              onFen={chatFen}
              onVariation={showLine}
            />
          ) : (
            <div className="card">
              <h2>Review</h2>
              <p className="muted">
                Start a review and the coach walks the game with you — critical moments first, and
                a question before the engine line.
              </p>
              <button className="btn" onClick={() => void startReview()}>
                start the review
              </button>
              {!swept && (
                <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
                  Running the sweep first gives the coach the whole-game trace to work from.
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
