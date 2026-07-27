"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { NotificationPrefs } from "@/lib/validation/notifications";
import { updateNotificationPrefs } from "@/server/actions/notification-prefs";

export type NotificationSettingsProps = {
  className?: string;
  /** The member's current prefs, server-fetched (absent row = defaults). */
  prefs: NotificationPrefs;
};

const TOGGLES: Array<{
  key: keyof NotificationPrefs;
  label: string;
  description: string;
}> = [
  {
    key: "notifyPostPublished",
    label: "Post published",
    description: "Email me when a scheduled post goes live.",
  },
  {
    key: "notifyPostFailed",
    label: "Post failed",
    description: "Email me when a scheduled post fails to publish.",
  },
  {
    key: "notifyAccountDisconnected",
    label: "Account disconnected",
    description:
      "Email me when a connected social account disconnects (e.g. an expired login).",
  },
];

/**
 * Per-member email notification toggles (F3). Optimistic flip → server action
 * (`notifications:manage`; the server writes only the caller's own row) →
 * revert + toast on failure. Applies to posts published/failed via Zernio
 * webhooks and account-disconnect alerts.
 */
export function NotificationSettings({
  className,
  prefs,
}: NotificationSettingsProps) {
  const [current, setCurrent] = useState(prefs);
  const [isPending, startTransition] = useTransition();

  function flip(key: keyof NotificationPrefs, checked: boolean) {
    const previous = current;
    setCurrent({ ...current, [key]: checked });
    startTransition(async () => {
      try {
        const result = await updateNotificationPrefs({ [key]: checked });
        if (!result.ok) {
          setCurrent(previous);
          toast.error(result.error.message ?? "Couldn't save that setting.");
          return;
        }
        // The server's merged row is the truth (a concurrent tab may differ).
        setCurrent(result.data);
      } catch {
        setCurrent(previous);
        toast.error("Something went wrong. Please try again.");
      }
    });
  }

  return (
    <div className={cn("flex w-full flex-col gap-4 md:gap-6", className)}>
      <Card>
        <CardHeader>
          <CardTitle>Email notifications</CardTitle>
          <CardDescription>
            Choose when POSTORY emails you about publishing activity. These
            settings only affect your own inbox.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {TOGGLES.map((toggle) => (
            <div
              key={toggle.key}
              className="flex items-center justify-between gap-4"
            >
              <div className="flex flex-col gap-0.5">
                <Label htmlFor={`notify-${toggle.key}`}>{toggle.label}</Label>
                <p className="text-sm text-muted-foreground">
                  {toggle.description}
                </p>
              </div>
              <Switch
                id={`notify-${toggle.key}`}
                checked={current[toggle.key]}
                disabled={isPending}
                onCheckedChange={(checked) => flip(toggle.key, checked)}
              />
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
