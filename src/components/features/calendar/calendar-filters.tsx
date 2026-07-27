"use client";

import { useQueryStates } from "nuqs";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { getPlatformConfig, PLATFORM_LIST } from "@/lib/platforms/config";
import {
  CALENDAR_STATUS_FILTERS,
  calendarParamParsers,
  type CalendarStatusFilter,
} from "./search-params";

const ALL = "all";

const STATUS_LABELS: Record<CalendarStatusFilter, string> = {
  all: "All statuses",
  scheduled: "Scheduled",
  published: "Published",
  failed: "Failed",
};

/**
 * The calendar filter row (F2): brand + status + platform. The brand dropdown
 * lists exactly the brands the member can see (the page's allowlist) and is
 * ALWAYS rendered — it's the calendar's only brand-scoping control, so it must
 * be discoverable (approvals-filters precedent). Mirrors the E2 approvals
 * filter pattern, with one difference — these are client-side predicates over
 * the already-fetched visible range, so they write the URL with
 * `shallow: true` (no RSC refetch).
 */
export function CalendarFilters({
  brands,
}: {
  brands: { id: string; name: string }[];
}) {
  const [filters, setFilters] = useQueryStates(
    {
      status: calendarParamParsers.status,
      platform: calendarParamParsers.platform,
      workspace: calendarParamParsers.workspace,
    },
    { shallow: true },
  );
  const hasFilters = Boolean(
    filters.status !== "all" || filters.platform || filters.workspace,
  );
  // Base UI's SelectValue renders the raw value — map to the human label.
  const brandName = new Map(brands.map((b) => [b.id, b.name]));

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        value={filters.workspace ?? ALL}
        onValueChange={(value) => {
          const v = value ?? ALL;
          void setFilters({ workspace: v === ALL ? null : v });
        }}
      >
        <SelectTrigger size="sm" className="w-40" aria-label="Brand">
          <SelectValue>
            {(value) =>
              value && value !== ALL
                ? (brandName.get(value) ?? "All brands")
                : "All brands"
            }
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All brands</SelectItem>
          {brands.map((brand) => (
            <SelectItem key={brand.id} value={brand.id}>
              {brand.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select
        value={filters.status}
        onValueChange={(value) => {
          const v = calendarParamParsers.status.parse(value ?? ALL) ?? "all";
          void setFilters({ status: v });
        }}
      >
        <SelectTrigger size="sm" className="w-36" aria-label="Status">
          <SelectValue>
            {(value) => STATUS_LABELS[(value as CalendarStatusFilter) ?? "all"]}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {CALENDAR_STATUS_FILTERS.map((status) => (
            <SelectItem key={status} value={status}>
              {STATUS_LABELS[status]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select
        value={filters.platform ?? ALL}
        onValueChange={(value) => {
          const v = value ?? ALL;
          void setFilters({
            platform: v === ALL ? null : calendarParamParsers.platform.parse(v),
          });
        }}
      >
        <SelectTrigger size="sm" className="w-40" aria-label="Platform">
          <SelectValue>
            {(value) =>
              value && value !== ALL
                ? (getPlatformConfig(value)?.label ?? "All platforms")
                : "All platforms"
            }
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All platforms</SelectItem>
          {PLATFORM_LIST.map((platform) => (
            <SelectItem key={platform.id} value={platform.id}>
              {platform.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {hasFilters && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() =>
            void setFilters({ status: "all", platform: null, workspace: null })
          }
        >
          Clear
        </Button>
      )}
    </div>
  );
}
