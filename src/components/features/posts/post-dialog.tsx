"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useActionForm } from "@/hooks/use-action-form";
import { PLATFORM_CONFIG, type Platform } from "@/lib/platforms/config";
import { resolveMediaAssets } from "@/lib/platforms/preview";
import type { PostContent } from "@/lib/validation/posts";
import type { PostStatus } from "@/server/domain/post-state";
import { schedulePost, unschedulePost } from "@/server/actions/posts";
import type { MediaAssetView } from "../composer/media-types";
import { PostPreview, type PreviewIdentity } from "../composer/post-preview";
import { STATUS_BADGE } from "./status-display";

export type Identities = Record<Platform, PreviewIdentity>;

/**
 * The structural subset of a post the dialog needs — satisfied by both the
 * Posts list's BrandPost (F1) and the calendar's CalendarPost (F2), so one
 * dialog serves both surfaces (§4 rule-of-two: extracted from posts-table when
 * the calendar became its second consumer).
 */
export type DialogPost = {
  id: string;
  status: PostStatus;
  content: PostContent | null;
  scheduledFor: Date | null;
};

/**
 * Feed-accurate post preview dialog + the status-appropriate action footer:
 *   - APPROVED → schedule (date + time in the brand's timezone);
 *   - SCHEDULED → unschedule;
 *   - everything else → read-only preview.
 * The mutating actions re-enforce post:schedule + the state machine server-side.
 */
export function PostDialog({
  post,
  brandName,
  timezone,
  identities,
  mediaAssets,
  canSchedule,
  onClose,
  onDone,
}: {
  post: DialogPost | null;
  brandName: string;
  timezone: string;
  identities: Identities;
  mediaAssets: MediaAssetView[];
  canSchedule: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  return (
    <Dialog open={post !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        {post && (
          <PostDialogBody
            // Key by identity: per-post state (active tab, schedule date/time)
            // must reset if the selected post changes while the dialog is
            // mounted — the tab literal from post A may not exist on post B.
            key={post.id}
            post={post}
            brandName={brandName}
            timezone={timezone}
            identities={identities}
            mediaAssets={mediaAssets}
            canSchedule={canSchedule}
            onDone={onDone}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function PostDialogBody({
  post,
  brandName,
  timezone,
  identities,
  mediaAssets,
  canSchedule,
  onDone,
}: {
  post: DialogPost;
  brandName: string;
  timezone: string;
  identities: Identities;
  mediaAssets: MediaAssetView[];
  canSchedule: boolean;
  onDone: () => void;
}) {
  const targets = post.content?.targets ?? [];
  const [tab, setTab] = useState<Platform | undefined>(targets[0]);

  return (
    <>
      <DialogTitle>{STATUS_BADGE[post.status].label}</DialogTitle>
      <DialogDescription className="sr-only">
        Preview and schedule this post.
      </DialogDescription>

      {targets.length > 0 && tab ? (
        <Tabs value={tab} onValueChange={(v) => setTab(v as Platform)}>
          <TabsList variant="line" className="overflow-x-auto">
            {targets.map((platform) => (
              <TabsTrigger key={platform} value={platform}>
                <span
                  className="size-2 rounded-full"
                  style={{ backgroundColor: PLATFORM_CONFIG[platform].color }}
                />
                {PLATFORM_CONFIG[platform].label}
              </TabsTrigger>
            ))}
          </TabsList>
          <div className="max-h-[50vh] overflow-y-auto">
            {targets.map((platform) => {
              const variant = post.content?.variants[platform];
              const assets = resolveMediaAssets(variant?.mediaIds, mediaAssets);
              return (
                <TabsContent key={platform} value={platform} className="pt-4">
                  <div className="mx-auto max-w-72">
                    <PostPreview
                      platform={platform}
                      caption={variant?.caption ?? ""}
                      assets={assets}
                      identity={
                        identities[platform] ?? {
                          handle: null,
                          avatarUrl: null,
                          name: brandName,
                        }
                      }
                    />
                  </div>
                </TabsContent>
              );
            })}
          </div>
        </Tabs>
      ) : (
        <p className="text-sm text-muted-foreground">No content yet.</p>
      )}

      {post.status === "APPROVED" && canSchedule && (
        <ScheduleFooter postId={post.id} timezone={timezone} onDone={onDone} />
      )}
      {post.status === "SCHEDULED" && (
        <UnscheduleFooter
          postId={post.id}
          scheduledFor={post.scheduledFor}
          timezone={timezone}
          canSchedule={canSchedule}
          onDone={onDone}
        />
      )}
    </>
  );
}

/** APPROVED → schedule: date + time (read in the brand tz) + Schedule. */
function ScheduleFooter({
  postId,
  timezone,
  onDone,
}: {
  postId: string;
  timezone: string;
  onDone: () => void;
}) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("09:00");
  const form = useActionForm(schedulePost, {
    onSuccess: () => {
      toast.success("Scheduled.");
      onDone();
    },
  });

  return (
    <DialogFooter className="flex-col items-stretch gap-3 sm:flex-col sm:items-stretch">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="date"
          aria-label="Schedule date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="w-40"
        />
        <Input
          type="time"
          aria-label="Schedule time"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          className="w-32"
        />
        <span className="text-xs text-muted-foreground">
          {timezone} — workspace timezone
        </span>
      </div>
      {form.message && (
        <p className="text-sm text-destructive">{form.message}</p>
      )}
      <Button
        type="button"
        disabled={form.pending || !date || !time}
        onClick={() => void form.run({ postId, date, time })}
      >
        {form.pending ? "Scheduling…" : "Schedule"}
      </Button>
    </DialogFooter>
  );
}

/** SCHEDULED → show the scheduled time + Unschedule. */
function UnscheduleFooter({
  postId,
  scheduledFor,
  timezone,
  canSchedule,
  onDone,
}: {
  postId: string;
  scheduledFor: Date | null;
  timezone: string;
  canSchedule: boolean;
  onDone: () => void;
}) {
  const form = useActionForm(unschedulePost, {
    onSuccess: () => {
      toast.success("Unscheduling — it will move back to Ready.");
      onDone();
    },
  });
  const when = scheduledFor
    ? new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: timezone,
      }).format(scheduledFor)
    : null;

  return (
    <DialogFooter className="flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-sm text-muted-foreground">
        {when ? `Scheduled for ${when} (${timezone})` : "Scheduled"}
      </p>
      {canSchedule && (
        <div className="flex flex-col items-stretch gap-1">
          {form.message && (
            <p className="text-sm text-destructive">{form.message}</p>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={form.pending}
            onClick={() => void form.run({ postId })}
          >
            {form.pending ? "Unscheduling…" : "Unschedule"}
          </Button>
        </div>
      )}
    </DialogFooter>
  );
}
