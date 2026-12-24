import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildJump } from "./jump.ts";
import { Markdown } from "./components/Markdown.tsx";

const moves = "e4 e5 Nf3 Nc6".split(" ");
const noop = () => {};
const jump = buildJump({
  moves,
  fens: ["start", ...moves],
  onJump: noop,
  onFen: noop,
  onVariation: noop,
});
const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text, jump }));

/** The syntax must never reach the reader, wherever the coach puts the move. */
test("a tagged move is a link inside bold, italics, lists and headings", () => {
  for (const text of [
    "1. **At [2.Nf3](game:2:.), what did you see?** Say more.",
    "*After [2.Nf3](game:2:.) it is equal*",
    "- **Why [2.Nf3](game:2:.) and not [2...Nc6](game:2:..)?**",
    "## The turn: [2.Nf3](game:2:.)",
    "[**2.Nf3**](game:2:.) and [`2.Nf3`](game:2:.)",
  ]) {
    const html = render(text);
    assert.match(html, /<button[^>]*>2\.Nf3<\/button>/, text);
    assert.doesNotMatch(html, /game:|\*|\]\(/, text);
  }
});

test("text after a nested link is kept, once", () => {
  assert.equal(
    render("**a [2.Nf3](game:2:.) b** c *d*").replace(/<[^>]+>/g, ""),
    "a 2.Nf3 b c d",
  );
});
