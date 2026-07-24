"use client";

import * as Sentry from "@sentry/nextjs";
import { TriangleAlert } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";

// Portal route-level error boundary (E4). Session-less + no dashboard link —
// mirrors the dashboard boundary otherwise (EmptyState + Sentry report).
export default function PortalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <div className="mx-auto max-w-md">
      <EmptyState
        className="border-solid"
        icon={<TriangleAlert className="size-5" />}
        title="Something went wrong"
        description="We couldn’t load this page. Please try again in a moment."
        action={<Button onClick={() => reset()}>Try again</Button>}
      />
    </div>
  );
}
