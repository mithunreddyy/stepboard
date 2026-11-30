/**
 * The board's wire. Under the visible path sits a wide highlighter stroke that CSS shows only on
 * wires control flowed through, so a finished run reads like a printout marked with a highlighter.
 */
import { BaseEdge, getBezierPath, type EdgeProps } from "@xyflow/react";

/** Draws the highlighter underlay first so the hairline wire stays crisp on top of it. */
export function HighlightEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style, interactionWidth }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  return (
    <>
      <path className="wire-highlight" d={path} pathLength={1} fill="none" />
      <BaseEdge path={path} markerEnd={markerEnd} style={style} interactionWidth={interactionWidth} />
    </>
  );
}
