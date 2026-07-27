"use client";

import { useDraggable } from "@dnd-kit/core";
import { brandAccent } from "@/lib/brand-accent";
import { PLATFORM_CONFIG } from "@/lib/platforms/config";
import { cn } from "@/lib/utils";
import { firstCaption } from "@/lib/validation/posts";
import type { CalendarPost } from "@/server/dal/posts";
import { STATUS_BADGE } from "../posts/status-display";

/**
 * A calendar post pill, per the mockup: status bg/fg tokens + a 3px left
 * border in the first target platform's color, single-line truncated caption.
 * `PillContent` is the pure visual (also rendered inside the DragOverlay);
 * `DraggablePill` wires @dnd-kit and the click-to-open-dialog affordance.
 */
export function PillContent({
  post,
  showBrandDot,
  className,
}: {
  post: CalendarPost;
  showBrandDot: boolean;
  className?: string;
}) {
  const platform = post.content?.targets[0];
  const caption = firstCaption(post.content) || "Untitled post";
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 rounded-[5px] px-1.5 py-0.75 text-[11px] font-medium",
        STATUS_BADGE[post.status].className,
        className,
      )}
      style={{
        borderLeft: `3px solid ${platform ? PLATFORM_CONFIG[platform].color : "transparent"}`,
      }}
    >
      {showBrandDot && (
        <span
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: brandAccent(post.brandId) }}
        />
      )}
      <span className="truncate">{caption}</span>
    </span>
  );
}

export function DraggablePill({
  post,
  showBrandDot,
  draggable,
  pending,
  onOpen,
}: {
  post: CalendarPost;
  showBrandDot: boolean;
  /** Only a SCHEDULED post, and only for post:schedule roles. */
  draggable: boolean;
  /** An optimistic move awaiting the server — render dimmed/pulsing. */
  pending: boolean;
  onOpen: () => void;
}) {
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: post.id,
    data: { post },
    disabled: !draggable,
  });
  const caption = firstCaption(post.content) || "Untitled post";
  return (
    <button
      ref={setNodeRef}
      type="button"
      data-post-id={post.id}
      // PointerSensor's 8px activation keeps a plain click a click → dialog.
      onClick={onOpen}
      title={showBrandDot ? `${post.brandName} — ${caption}` : caption}
      className={cn(
        "block w-full min-w-0 text-left",
        draggable && "cursor-grab active:cursor-grabbing",
        isDragging && "opacity-40",
        pending && "animate-pulse opacity-60",
      )}
      // Deliberately NOT spreading useDraggable's `attributes`: this is
      // already a native <button> (role/tabIndex covered), keyboard drag is a
      // flagged follow-up (the dialog is the keyboard path), and the generated
      // aria-describedby / aria-disabled break SSR hydration (module-counter
      // ids differ server vs client) and mark non-draggable pills as disabled
      // to AT even though click-to-preview still works.
      {...listeners}
    >
      <PillContent post={post} showBrandDot={showBrandDot} />
    </button>
  );
}
