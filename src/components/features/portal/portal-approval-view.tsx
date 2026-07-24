"use client";

import { CheckCircle2, PartyPopper } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useActionForm } from "@/hooks/use-action-form";
import { PLATFORM_CONFIG, type Platform } from "@/lib/platforms/config";
import { resolveMediaAssets } from "@/lib/platforms/preview";
import type { PostContent } from "@/lib/validation/posts";
import {
  clientApprovePost,
  clientRequestChanges,
} from "@/server/actions/portal";
import type { MediaAssetView } from "../composer/media-types";
import { PostPreview, type PreviewIdentity } from "../composer/post-preview";

type PortalApprovalViewProps = {
  token: string;
  postId: string;
  orgName: string | null;
  brandName: string;
  brandLogoUrl: string | null;
  content: PostContent | null;
  mediaAssets: MediaAssetView[];
  identities: Record<Platform, PreviewIdentity>;
};

/**
 * The client-facing approval surface (E4). Mobile-first, no account: an agency
 * header, the feed-accurate preview per targeted platform (reuses the C5
 * PostPreview, like the internal review dialog — but no discussion thread, so
 * internal notes stay internal), and the two decisions. Approve is one tap;
 * Request changes reveals a required note. On success the whole view flips to a
 * confirmation — the token can't act again (the post has left CLIENT_REVIEW).
 */
export function PortalApprovalView({
  token,
  postId,
  orgName,
  brandName,
  brandLogoUrl,
  content,
  mediaAssets,
  identities,
}: PortalApprovalViewProps) {
  const targets = content?.targets ?? [];
  const [tab, setTab] = useState<Platform | undefined>(targets[0]);
  const [mode, setMode] = useState<"idle" | "changes">("idle");
  const [note, setNote] = useState("");
  const [done, setDone] = useState<"approved" | "changes" | null>(null);

  const approve = useActionForm(clientApprovePost, {
    onSuccess: () => setDone("approved"),
  });
  const changes = useActionForm(clientRequestChanges, {
    onSuccess: () => setDone("changes"),
  });

  if (done) {
    return (
      <Confirmation variant={done} orgName={orgName} brandName={brandName} />
    );
  }

  return (
    <div className="mx-auto flex max-w-md flex-col gap-5">
      <AgencyHeader
        orgName={orgName}
        brandName={brandName}
        brandLogoUrl={brandLogoUrl}
      />

      <div className="rounded-2xl border bg-card p-4 shadow-sm">
        {targets.length === 0 || !tab ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            There’s nothing to preview yet.
          </p>
        ) : (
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
            {targets.map((platform) => {
              const variant = content?.variants[platform];
              const assets = resolveMediaAssets(variant?.mediaIds, mediaAssets);
              return (
                <TabsContent key={platform} value={platform} className="pt-4">
                  <div className="mx-auto max-w-72">
                    <PostPreview
                      platform={platform}
                      caption={variant?.caption ?? ""}
                      assets={assets}
                      identity={identities[platform]}
                    />
                  </div>
                </TabsContent>
              );
            })}
          </Tabs>
        )}
      </div>

      {/* Decision area — sticky at the bottom on small screens so it's always reachable. */}
      <div className="sticky bottom-4 rounded-2xl border bg-card p-4 shadow-sm">
        {mode === "changes" ? (
          <div className="space-y-3">
            <div className="space-y-1">
              <label
                htmlFor="portal-note"
                className="text-sm font-medium text-foreground"
              >
                What would you like changed?
              </label>
              <Textarea
                id="portal-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={4}
                placeholder="Share your feedback for the team…"
              />
            </div>
            {(changes.message || changes.fieldErrors?.note) && (
              <p role="alert" className="text-sm text-destructive">
                {changes.message ?? changes.fieldErrors?.note?.[0]}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={changes.pending}
                onClick={() => setMode("idle")}
              >
                Back
              </Button>
              <Button
                type="button"
                disabled={changes.pending || note.trim() === ""}
                onClick={() =>
                  void changes.run({ token, postId, note: note.trim() })
                }
              >
                {changes.pending ? "Sending…" : "Send feedback"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <Button
              type="button"
              className="w-full"
              size="lg"
              disabled={approve.pending}
              onClick={() => void approve.run({ token, postId })}
            >
              {approve.pending ? "Approving…" : "Approve this post"}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={() => setMode("changes")}
            >
              Request changes
            </Button>
            {approve.message && (
              <p role="alert" className="text-center text-sm text-destructive">
                {approve.message}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Agency-branded header (E4 checkbox: "agency logo header"). */
function AgencyHeader({
  orgName,
  brandName,
  brandLogoUrl,
}: {
  orgName: string | null;
  brandName: string;
  brandLogoUrl: string | null;
}) {
  const agency = orgName ?? "Your agency";
  return (
    <div className="flex items-center gap-3 px-1">
      {brandLogoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- agency/brand logo, client-side only
        <img
          src={brandLogoUrl}
          alt=""
          className="size-10 rounded-xl border object-cover"
        />
      ) : (
        <div className="flex size-10 items-center justify-center rounded-xl bg-primary font-heading text-lg font-bold text-primary-foreground">
          {agency.charAt(0).toUpperCase()}
        </div>
      )}
      <div className="min-w-0">
        <p className="truncate font-heading text-base font-semibold">
          {agency}
        </p>
        <p className="truncate text-sm text-muted-foreground">
          Review this {brandName} post
        </p>
      </div>
    </div>
  );
}

/** Post-decision confirmation — the token can no longer act (post left CLIENT_REVIEW). */
function Confirmation({
  variant,
  orgName,
  brandName,
}: {
  variant: "approved" | "changes";
  orgName: string | null;
  brandName: string;
}) {
  const agency = orgName ?? "the team";
  const approved = variant === "approved";
  return (
    <div className="mx-auto max-w-md">
      <div className="flex flex-col items-center rounded-2xl border bg-card px-6 py-12 text-center shadow-sm">
        <div className="mb-4 flex size-12 items-center justify-center rounded-2xl bg-accent text-primary">
          {approved ? (
            <PartyPopper className="size-6" />
          ) : (
            <CheckCircle2 className="size-6" />
          )}
        </div>
        <h1 className="font-heading text-lg font-semibold">
          {approved ? "Post approved" : "Feedback sent"}
        </h1>
        <p className="mt-2 max-w-sm text-sm text-muted-foreground">
          {approved
            ? `Thanks! This ${brandName} post is approved and ${agency} can schedule it. You can close this page.`
            : `Thanks! Your feedback has gone to ${agency}. They’ll make the changes and send the post back for review. You can close this page.`}
        </p>
      </div>
    </div>
  );
}
