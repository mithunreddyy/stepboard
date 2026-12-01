/**
 * The board with the flow library's provider around it, in one module so both load together.
 */
import { ReactFlowProvider } from "@xyflow/react";
import type { ComponentProps } from "react";
import { Workspace } from "./Workspace.tsx";

export function Board(props: ComponentProps<typeof Workspace>) {
  return (
    <ReactFlowProvider>
      <Workspace {...props} />
    </ReactFlowProvider>
  );
}
