/**
 * One shared SSE connection for the whole board. Components register listeners instead of each
 * opening their own EventSource, so a busy board still holds a single stream.
 */
import { useEffect, useRef } from "react";
import { subscribeLive, type LiveMessage } from "../api.ts";

const listeners = new Set<(m: LiveMessage) => void>();
let close: (() => void) | null = null;

/** Opens the stream on first use; closes it when the last listener leaves. */
function addListener(fn: (m: LiveMessage) => void): () => void {
  listeners.add(fn);
  close ??= subscribeLive((m) => listeners.forEach((l) => l(m)));
  return () => {
    listeners.delete(fn);
    if (!listeners.size && close) {
      close();
      close = null;
    }
  };
}

/** Calls `handler` for every live message; the latest handler is always used without resubscribing. */
export function useLive(handler: (m: LiveMessage) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => addListener((m) => ref.current(m)), []);
}
