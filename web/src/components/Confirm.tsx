/** `await confirm(...)` backed by a shadcn alert dialog, mounted once by the app. */
import { useEffect, useState } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

interface Ask {
  message: string;
  action: string;
  resolve: (ok: boolean) => void;
}

let ask: ((a: Ask) => void) | null = null;

/** Asks the person to confirm; resolves false if they cancel. `action` names the confirming button. */
export function confirm(message: string, action: string): Promise<boolean> {
  return new Promise((resolve) => (ask ? ask({ message, action, resolve }) : resolve(false)));
}

export function ConfirmHost() {
  const [pending, setPending] = useState<Ask | null>(null);
  useEffect(() => {
    ask = setPending;
    return () => {
      ask = null;
    };
  }, []);
  const answer = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };
  return (
    <AlertDialog open={!!pending} onOpenChange={(open) => !open && answer(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{pending?.action}?</AlertDialogTitle>
          <AlertDialogDescription>{pending?.message}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => answer(false)}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>{pending?.action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
