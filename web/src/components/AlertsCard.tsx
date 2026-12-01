/** The switch for browser notifications when a run needs approval. */
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useState } from "react";
import { alertsOn, setAlerts } from "../lib/alerts.ts";

export function AlertsCard() {
  const [on, setOn] = useState(alertsOn);
  const [refused, setRefused] = useState(false);
  const supported = typeof Notification !== "undefined";

  const change = async (wanted: boolean) => {
    const now = await setAlerts(wanted);
    setOn(now);
    setRefused(wanted && !now);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Approval alerts</h2>
        </CardTitle>
        <CardDescription>A notification from this browser when a run stops to wait for you. It works while StepBoard is open in a tab, and nothing is sent anywhere else. Some phones can only show the count in the tab title.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2">
        <Label className="min-h-11 gap-3">
          <Checkbox checked={on} disabled={!supported} onCheckedChange={(v) => void change(v === true)} />
          Notify me about approvals
        </Label>
        {!supported && <p className="text-sm text-muted-foreground">This browser has no notifications.</p>}
        {refused && (
          <p className="text-sm text-muted-foreground" role="status">
            The browser is blocking notifications for this page. Allow them in its site settings, then try again.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
