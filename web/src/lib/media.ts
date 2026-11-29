/**
 * Media-query state for layout decisions that CSS alone can't make, such as marking an
 * off-screen drawer `inert` so keyboard focus can't land inside it.
 */
import { useEffect, useState } from "react";

/** True while `query` matches; updates when the viewport crosses the breakpoint. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    /** Mirrors the media query into state. */
    const onChange = () => setMatches(mq.matches);
    mq.addEventListener("change", onChange);
    onChange();
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}
