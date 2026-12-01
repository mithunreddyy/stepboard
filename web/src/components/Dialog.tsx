/** The board's modal: a titled shadcn dialog with an optional footer. Focus and Escape come from it. */
import type { ReactNode } from "react";
import { Dialog as Root, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Props for the dialog. */
interface Props {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}

/** Shows `children` in a modal while `open` is true. */
export function Dialog({ open, title, onClose, children, footer, wide }: Props) {
  return (
    <Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className={`flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 ${wide ? "sm:max-w-2xl" : "sm:max-w-md"}`}>
        <DialogHeader className="border-b px-4 py-3 pr-14 text-left">
          <DialogTitle className="text-lg">{title}</DialogTitle>
          <DialogDescription className="sr-only">{title}</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-3 overflow-y-auto px-4 py-3">{children}</div>
        {footer && <DialogFooter className="border-t px-4 py-3">{footer}</DialogFooter>}
      </DialogContent>
    </Root>
  );
}
