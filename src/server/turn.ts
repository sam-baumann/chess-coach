import type { ReviewEvent } from "../shared/events.ts";

/**
 * What the agent is in the middle of, for a page that connects part-way through.
 * Finished messages are in the database; this holds only what isn't yet: the
 * steps still running and the reply being written.
 */
export class Turn {
  busy = false;
  private unfinished = new Map<string, ReviewEvent>();

  start(): void {
    this.busy = true;
  }

  end(): void {
    this.busy = false;
    this.unfinished.clear();
  }

  apply(e: ReviewEvent): void {
    if (e.type === "tool_start") this.unfinished.set(e.toolUseId, e);
    if (e.type === "tool_end") this.unfinished.delete(e.toolUseId);
    if (e.type === "assistant_delta") {
      const sofar = this.unfinished.get(e.blockId);
      const text = sofar?.type === "assistant_delta" ? sofar.text + e.text : e.text;
      this.unfinished.set(e.blockId, { ...e, text });
    }
    if (e.type === "assistant_text") this.unfinished.delete(e.blockId);
    // Not the end of being busy: a message queued behind this one may still run.
    if (e.type === "turn_done" || e.type === "error") this.unfinished.clear();
  }

  /** Events that bring a page showing the stored messages up to this moment. */
  events(): ReviewEvent[] {
    return [...this.unfinished.values()];
  }
}
