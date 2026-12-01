/**
 * Telling the person a run is waiting for them: a count in the tab title, and a browser
 * notification if they asked for one. Both work only while StepBoard is open in a tab.
 */
import { useEffect, useRef } from "react";

const PREF = "stepboard.alerts";

export function alertsOn(): boolean {
  try {
    return localStorage.getItem(PREF) === "on" && typeof Notification !== "undefined" && Notification.permission === "granted";
  } catch {
    return false;
  }
}

/** Asks the browser (only ever from a click) and remembers the choice. Returns whether alerts are on. */
export async function setAlerts(on: boolean): Promise<boolean> {
  const allowed = on && typeof Notification !== "undefined" && (await Notification.requestPermission()) === "granted";
  try {
    localStorage.setItem(PREF, allowed ? "on" : "off");
  } catch {
    /* storage blocked: alerts can't be remembered, so they stay off */
  }
  return alertsOn();
}

/** `pending` is null until first known, so approvals already waiting at load don't raise a notification. */
export function useApprovalAlerts(pending: number | null): void {
  const last = useRef<number | null>(null);
  useEffect(() => {
    document.title = pending ? `(${pending}) StepBoard` : "StepBoard";
    if (pending === null) return;
    if (last.current !== null && pending > last.current && alertsOn()) {
      try {
        const note = new Notification("StepBoard needs your approval", { body: pending === 1 ? "A run is waiting for you." : `${pending} runs are waiting for you.`, tag: "stepboard-approvals" });
        note.onclick = () => {
          window.focus();
          window.location.hash = "#/approvals";
          note.close();
        };
      } catch {
        // Some phone browsers allow permission but refuse this; the tab title still shows the count.
        void setAlerts(false);
      }
    }
    last.current = pending;
  }, [pending]);
}
