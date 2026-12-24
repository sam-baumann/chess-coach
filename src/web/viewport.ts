import { useEffect, useState } from "react";

/** Below this there is a keyboard up, and room for little but the board and the text. */
const SHORT = 480;

/**
 * Publishes the height actually visible as `--visible-h`, and returns whether it
 * is short. CSS can't see this itself: iOS lays its keyboard over the page
 * without changing any viewport unit, which would hide the message box.
 */
export function useVisibleHeight(): boolean {
  const [short, setShort] = useState(false);

  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const root = document.documentElement;
    const update = () => {
      // Pinch-zooming shrinks the visual viewport too, and is not a keyboard.
      if (view.scale > 1.01) return;
      root.style.setProperty("--visible-h", `${view.height}px`);
      setShort(view.height < SHORT);
      // iOS also scrolls the page to reveal the field; it already fits.
      if (view.offsetTop > 0 && document.querySelector(".review-page.pinned")) window.scrollTo(0, 0);
    };
    update();
    view.addEventListener("resize", update);
    return () => {
      view.removeEventListener("resize", update);
      root.style.removeProperty("--visible-h");
    };
  }, []);

  return short;
}
