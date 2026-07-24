import { LinkIcon } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";

// Portal not-found (E4). A bad / expired / revoked / already-decided magic link
// all land here — the same 404 shape, revealing nothing (§7). No dashboard
// back-link: the client has no account to return to.
export default function PortalNotFound() {
  return (
    <div className="mx-auto max-w-md">
      <EmptyState
        className="border-solid"
        icon={<LinkIcon className="size-5" />}
        title="This link isn’t available"
        description="This approval link is invalid, has expired, or the post has already been reviewed. Ask your agency to send a fresh link."
      />
    </div>
  );
}
