"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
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
import { cn } from "@/lib/utils";
import type { BrandPost } from "@/server/dal/posts";
import { schedulePost, unschedulePost } from "@/server/actions/posts";
import type { MediaAssetView } from "../composer/media-types";
import { PostPreview, type PreviewIdentity } from "../composer/post-preview";
import { STATUS_BADGE } from "./status-display";

type Identities = Record<Platform, PreviewIdentity>;

/**
 * Per-brand Posts list (F1), matched to the postory-design Posts mockup: a
 * status-filtered table (Post · Platforms · Status · Author · When) that is the
 * home for APPROVED posts (which the approvals queue drops on approval). Clicking
 * a row opens a feed-accurate preview + the status-appropriate action:
 *   - APPROVED → schedule (date + time in the brand's timezone);
 *   - SCHEDULED → unschedule;
 *   - DRAFT / CHANGES_REQUESTED → the composer;
 *   - everything else → read-only preview.
 * The mutating actions re-enforce post:schedule + the state machine server-side.
 */
export function PostsTable({
  posts,
  brandId,
  brandName,
  timezone,
  identities,
  mediaAssets,
  canSchedule,
}: {
  posts: BrandPost[];
  brandId: string;
  brandName: string;
  timezone: string;
  identities: Identities;
  mediaAssets: MediaAssetView[];
  canSchedule: boolean;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<BrandPost | null>(null);

  // Fixed instant + fixed tz → server and client format identically (no
  // hydration mismatch). "When" reads in the brand's (workspace) timezone.
  const whenFmt = useMemo(
    () =>
      new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: timezone,
      }),
    [timezone],
  );

  function onRowClick(post: BrandPost) {
    if (post.status === "DRAFT" || post.status === "CHANGES_REQUESTED") {
      router.push(`/brands/${brandId}/composer?post=${post.id}`);
      return;
    }
    setSelected(post);
  }

  return (
    <>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <div className="min-w-[760px]">
          <div className="grid grid-cols-[minmax(200px,1fr)_110px_150px_130px_120px] items-center gap-0 border-b bg-muted/40 px-4 py-2.5 text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
            <span>Post</span>
            <span>Platforms</span>
            <span>Status</span>
            <span>Author</span>
            <span className="text-right">When</span>
          </div>
          {posts.map((post) => {
            const targets = post.content?.targets ?? [];
            const badge = STATUS_BADGE[post.status];
            const when =
              post.scheduledFor &&
              (post.status === "SCHEDULED" ||
                post.status === "PUBLISHING" ||
                post.status === "PUBLISHED")
                ? whenFmt.format(post.scheduledFor)
                : "—";
            return (
              <button
                key={post.id}
                type="button"
                onClick={() => onRowClick(post)}
                className="grid w-full grid-cols-[minmax(200px,1fr)_110px_150px_130px_120px] items-center gap-0 border-b px-4 py-3 text-left last:border-b-0 hover:bg-muted/40"
              >
                <span className="truncate pr-4 text-sm">
                  {captionOf(post) || (
                    <span className="text-muted-foreground">Untitled post</span>
                  )}
                </span>
                <span className="flex items-center gap-1">
                  {targets.map((p) => (
                    <span
                      key={p}
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: PLATFORM_CONFIG[p].color }}
                      title={PLATFORM_CONFIG[p].label}
                    />
                  ))}
                </span>
                <span>
                  <span
                    className={cn(
                      "inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold",
                      badge.className,
                    )}
                  >
                    {badge.label}
                  </span>
                </span>
                <span className="truncate text-sm text-muted-foreground">
                  {post.createdByName ?? "—"}
                </span>
                <span className="text-right text-xs text-muted-foreground">
                  {when}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <PostDialog
        post={selected}
        brandName={brandName}
        timezone={timezone}
        identities={identities}
        mediaAssets={mediaAssets}
        canSchedule={canSchedule}
        onClose={() => setSelected(null)}
        onDone={() => {
          setSelected(null);
          router.refresh();
        }}
      />
    </>
  );
}

/** First target's caption (trimmed) — the collapsed list-row title. */
function captionOf(post: BrandPost): string {
  const platform = post.content?.targets[0];
  return platform
    ? (post.content?.variants[platform]?.caption ?? "").trim()
    : "";
}

function PostDialog({
  post,
  brandName,
  timezone,
  identities,
  mediaAssets,
  canSchedule,
  onClose,
  onDone,
}: {
  post: BrandPost | null;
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
  post: BrandPost;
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
