import { viewPaths } from "@better-auth-ui/core";
import { notFound } from "next/navigation";
import { Settings } from "@/components/auth/settings/settings";
import { getAuthCtx } from "@/server/auth/context";
import { getNotificationPrefs } from "@/server/dal/notification-prefs";

// /settings/{account,security,organizations,notifications} — "organizations"
// is contributed by the organization plugin; "notifications" is our F3 tab.
const validPaths = [
  ...Object.values(viewPaths.settings),
  "organizations",
  "notifications",
];

export default async function SettingsPage({
  params,
}: {
  params: Promise<{ path: string }>;
}) {
  const { path } = await params; // Next 16: params is a Promise
  if (!validPaths.includes(path)) notFound();

  // The member's own toggles (F3) — one org+member-scoped row, defaults when
  // absent. Fetched here (RSC) and passed down as a serializable prop.
  const ctx = await getAuthCtx();
  const notificationPrefs = await getNotificationPrefs(ctx);

  return <Settings path={path} notificationPrefs={notificationPrefs} />;
}
