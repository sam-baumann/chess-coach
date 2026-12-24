import { useEffect, useMemo, useRef, useState } from "react";
import type { ReviewEvent, ReviewMessage, ReviewSession } from "@shared/events.ts";
import { api, streamReview } from "../api.ts";
import { buildJump } from "../jump.ts";
import { Markdown } from "./Markdown.tsx";

type Item =
  | { kind: "message"; id: string; role: "user" | "assistant"; text: string; streaming?: boolean; sending?: boolean }
  | { kind: "tool"; id: string; name: string; summary: string; state: "running" | "done" | "error" };

/** Away longer than this, a page may be holding a connection that is already dead. */
const STALE_MS = 10_000;

const stored = (messages: ReviewMessage[]): Item[] =>
  messages.map((m) => ({ kind: "message", id: `stored:${m.id}`, role: m.role, text: m.content }));

/**
 * Renders the agent's work as it happens. Tool events matter as much as text:
 * a depth-22 probe of six moments takes a couple of minutes, and without
 * "probing 4 moment(s) at depth 22" on screen that is indistinguishable from a
 * hang.
 */
export function ChatPane({
  session,
  moves,
  fens,
  onJump,
  onFen,
  onVariation,
}: {
  session: ReviewSession;
  moves: string[];
  fens: string[];
  onJump: (ply: number) => void;
  /** Show a position the coach quoted that the game never reached. */
  onFen: (fen: string) => void;
  /** Show a half-move of a line the coach named but the game never played. */
  onVariation: (line: string, step: number) => void;
}) {
  const [items, setItems] = useState<Item[]>(() => stored(session.messages));
  const [thinking, setThinking] = useState(false);
  const [draft, setDraft] = useState("");
  const [skills, setSkills] = useState<string[]>([]);
  const [disconnected, setDisconnected] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  /** Position references in the coach's replies become board moves — see buildJump. */
  const jump = useMemo(
    () => buildJump({ fens, moves, onJump, onFen, onVariation }),
    [fens, moves, onJump, onFen, onVariation],
  );

  useEffect(() => {
    const open = () =>
      streamReview(
        session.id,
        (e: ReviewEvent) => {
          setItems((prev) => reduce(prev, e));
          if (e.type === "snapshot") setThinking(e.busy && !e.current.some((c) => c.type === "assistant_delta"));
          if (e.type === "session") setSkills(e.skills);
          if (e.type === "thinking") setThinking(true);
          // "error" clears it too: an error is exactly when the agent loop ends, so
          // leaving the spinner up would pair the ⚠ with a permanent "thinking…".
          if (
            e.type === "assistant_delta" ||
            e.type === "assistant_text" ||
            e.type === "turn_done" ||
            e.type === "error"
          ) {
            setThinking(false);
          }
        },
        (connected) => {
          setDisconnected(!connected);
          if (!connected) setThinking(false);
        },
      );
    let stop = open();
    // A phone that slept can come back to a connection that looks open and isn't.
    // Reconnecting brings a snapshot, so nothing said meanwhile is missed.
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.hidden) hiddenAt = Date.now();
      else if (Date.now() - hiddenAt > STALE_MS) {
        stop();
        stop = open();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [session.id]);

  // Follow the tail only while the reader is already at the bottom, so scrolling
  // back to re-read a question isn't yanked away by the next delta.
  useEffect(() => {
    const el = logRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [items, thinking]);

  // The same when the log itself changes size: a phone's keyboard, or the board
  // above it growing, would otherwise cut off the end of the last message.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  async function send() {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    const id = `local:${Date.now()}`;
    setItems((prev) => [...prev, { kind: "message", id, role: "user", text, sending: true }]);
    setThinking(true);
    const sent = (prev: Item[]) => prev.map((i) => (i.id === id ? { ...i, sending: false } : i));
    try {
      await api.say(session.id, text);
      setItems(sent);
    } catch (err) {
      setItems((prev) => [
        ...sent(prev),
        { kind: "message", id: `err:${Date.now()}`, role: "assistant", text: `⚠ ${(err as Error).message}` },
      ]);
      setThinking(false);
      // Put the text back rather than making the user retype a question they may
      // have spent a while on — but only if they haven't started a new one.
      setDraft((current) => current || text);
    }
  }

  return (
    <div className="chat">
      <div
        className="chat-log"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {items.length === 0 && (
          <p className="muted">
            Ask for the review, or start with a question of your own — &ldquo;what went wrong
            around move 20?&rdquo;
            {skills.length > 0 && (
              <>
                <br />
                <span className="mono" style={{ fontSize: 11.5 }}>
                  skills loaded: {skills.join(", ")}
                </span>
              </>
            )}
          </p>
        )}

        {items.map((item) =>
          item.kind === "tool" ? (
            <p key={item.id} className={`tool ${item.state}`}>
              <span className="dot" />
              {item.summary}
            </p>
          ) : (
            <div key={item.id} className={`msg ${item.role}`}>
              <div className="who">{item.role === "user" ? "you" : "coach"}</div>
              <div className="body">
                <Markdown text={item.text} jump={jump} streaming={item.streaming} />
              </div>
            </div>
          ),
        )}

        {thinking && (
          <p className="tool running">
            <span className="dot" />
            thinking…
          </p>
        )}

        {disconnected && (
          <p className="tool error">
            <span className="dot" />
            connection lost — retrying. The coach keeps working, and its answer appears when you're back.
          </p>
        )}
      </div>

      <div className="composer">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="What were you thinking on move…?"
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter is the newline. isComposing guards IME
            // input, where Enter commits the candidate and must not also send.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="btn" onClick={() => void send()} disabled={!draft.trim()}>
          send
        </button>
      </div>
    </div>
  );
}

/** Fold one wire event into the transcript. */
function reduce(prev: Item[], e: ReviewEvent): Item[] {
  switch (e.type) {
    case "snapshot": {
      // A message still on its way to the server isn't in the snapshot yet.
      const last = e.messages.findLast((m) => m.role === "user");
      const sending = prev.filter((i) => i.kind === "message" && i.sending && i.text !== last?.content);
      return [...e.current.reduce(reduce, stored(e.messages)), ...sending];
    }
    case "assistant_delta": {
      const id = `blk:${e.blockId}`;
      const idx = prev.findIndex((i) => i.id === id);
      if (idx === -1) {
        return [...prev, { kind: "message", id, role: "assistant", text: e.text, streaming: true }];
      }
      const next = [...prev];
      const item = next[idx];
      if (item.kind === "message") next[idx] = { ...item, text: item.text + e.text };
      return next;
    }
    case "assistant_text": {
      // The complete block supersedes any deltas accumulated for it.
      const id = `blk:${e.blockId}`;
      const idx = prev.findIndex((i) => i.id === id);
      if (idx === -1) return [...prev, { kind: "message", id, role: "assistant", text: e.text }];
      const next = [...prev];
      const item = next[idx];
      if (item.kind === "message") next[idx] = { ...item, text: e.text, streaming: false };
      return next;
    }
    case "tool_start":
      return [
        ...prev,
        { kind: "tool", id: `tool:${e.toolUseId}`, name: e.name, summary: e.summary, state: "running" },
      ];
    case "tool_end":
      return prev.map((i) =>
        i.kind === "tool" && i.id === `tool:${e.toolUseId}`
          ? { ...i, state: e.isError ? "error" : "done" }
          : i,
      );
    case "error":
      return [...prev, { kind: "message", id: `err:${Date.now()}`, role: "assistant", text: `⚠ ${e.message}` }];
    default:
      return prev;
  }
}
