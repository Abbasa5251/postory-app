import "server-only";
import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import { APP_NAME, send } from "./send";

/**
 * Product notification emails (E3) — post lifecycle (submit/approve/changes) +
 * @mentions. Sent only from the post-notification Inngest job (§16 / ADR-003),
 * never a request handler. Self-contained React Email components (better-auth-ui
 * templates cover only auth flows); the shared `send` helper (§4) does the wire.
 */

// Minimal inline styles — email clients ignore external CSS. Neutral, brandable
// later; kept lean so the template stays a single obvious block.
const styles = {
  body: { backgroundColor: "#f4f4f5", fontFamily: "system-ui, sans-serif" },
  container: {
    backgroundColor: "#ffffff",
    borderRadius: "12px",
    margin: "24px auto",
    maxWidth: "480px",
    padding: "32px",
  },
  heading: { fontSize: "18px", fontWeight: 600, margin: "0 0 12px" },
  text: {
    color: "#3f3f46",
    fontSize: "14px",
    lineHeight: "22px",
    margin: "0 0 12px",
  },
  quote: {
    borderLeft: "3px solid #e4e4e7",
    color: "#52525b",
    fontSize: "14px",
    lineHeight: "22px",
    margin: "0 0 16px",
    padding: "4px 0 4px 12px",
  },
  button: {
    backgroundColor: "#0d9488",
    borderRadius: "8px",
    color: "#ffffff",
    display: "inline-block",
    fontSize: "14px",
    fontWeight: 600,
    padding: "10px 20px",
    textDecoration: "none",
  },
  footer: { color: "#a1a1aa", fontSize: "12px", margin: "16px 0 0" },
} as const;

function NotificationEmail(props: {
  preview: string;
  heading: string;
  intro: string;
  /** Optional quoted block: the post caption excerpt or a change/mention note. */
  quote?: string | null;
  ctaLabel: string;
  ctaUrl: string;
  /**
   * Footer line. Defaults to the member-oriented note; the client-portal email
   * (E4) overrides it — its recipient is an external client, not a workspace
   * member.
   */
  footer?: string;
}) {
  return (
    <Html>
      <Head />
      <Preview>{props.preview}</Preview>
      <Body style={styles.body}>
        <Container style={styles.container}>
          <Heading style={styles.heading}>{props.heading}</Heading>
          <Text style={styles.text}>{props.intro}</Text>
          {props.quote ? <Text style={styles.quote}>{props.quote}</Text> : null}
          <Section>
            <Button style={styles.button} href={props.ctaUrl}>
              {props.ctaLabel}
            </Button>
          </Section>
          <Hr />
          <Text style={styles.footer}>
            {props.footer ??
              `You’re receiving this because you’re a member of a ${APP_NAME} workspace.`}
          </Text>
        </Container>
      </Body>
    </Html>
  );
}

/** Shorten a caption/comment for an email quote line. */
function excerpt(text: string, max = 160): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export async function sendPostSubmittedEmail(input: {
  to: string;
  brandName: string;
  submittedByName: string;
  captionExcerpt: string;
  url: string;
}) {
  await send(
    input.to,
    `New post to review — ${input.brandName}`,
    <NotificationEmail
      preview={`${input.submittedByName} submitted a post for ${input.brandName}`}
      heading="A post is ready for your review"
      intro={`${input.submittedByName} submitted a post for ${input.brandName} and it’s waiting for your approval.`}
      quote={input.captionExcerpt ? excerpt(input.captionExcerpt) : null}
      ctaLabel="Review post"
      ctaUrl={input.url}
    />,
  );
}

export async function sendPostApprovedEmail(input: {
  to: string;
  brandName: string;
  approvedByName: string;
  captionExcerpt: string;
  note?: string | null;
  url: string;
}) {
  await send(
    input.to,
    `Your post was approved — ${input.brandName}`,
    <NotificationEmail
      preview={`${input.approvedByName} approved your post for ${input.brandName}`}
      heading="Your post was approved"
      intro={`${input.approvedByName} approved your post for ${input.brandName}.`}
      quote={input.note ? excerpt(input.note) : null}
      ctaLabel="View post"
      ctaUrl={input.url}
    />,
  );
}

export async function sendPostChangesRequestedEmail(input: {
  to: string;
  brandName: string;
  requestedByName: string;
  note: string;
  url: string;
}) {
  await send(
    input.to,
    `Changes requested — ${input.brandName}`,
    <NotificationEmail
      preview={`${input.requestedByName} requested changes on your post`}
      heading="Changes were requested"
      intro={`${input.requestedByName} requested changes on your post for ${input.brandName}:`}
      quote={excerpt(input.note)}
      ctaLabel="Open post"
      ctaUrl={input.url}
    />,
  );
}

/**
 * Client approval-request email (E4) — the magic-link email an external client
 * receives when a post enters CLIENT_REVIEW (or the agency resends the link).
 * Client-facing (not a workspace member), so its footer differs; the CTA opens
 * the tokenized portal page. Sent only from the client-review Inngest job.
 */
export async function sendClientApprovalRequestEmail(input: {
  to: string;
  brandName: string;
  orgName: string;
  captionExcerpt: string;
  url: string;
}) {
  await send(
    input.to,
    `A post is ready for your review — ${input.brandName}`,
    <NotificationEmail
      preview={`${input.orgName} shared a ${input.brandName} post for your approval`}
      heading="A post is ready for your review"
      intro={`${input.orgName} has a ${input.brandName} post waiting for your approval. Review it and approve or request changes — no account needed.`}
      quote={input.captionExcerpt ? excerpt(input.captionExcerpt) : null}
      ctaLabel="Review post"
      ctaUrl={input.url}
      footer={`You’re receiving this because ${input.orgName} shared a post for your approval. This link is private — don’t forward it.`}
    />,
  );
}

/**
 * One line per platform outcome for the publish emails (F3): "Instagram —
 * live (link in the app)" / "TikTok — failed: Rate limit exceeded".
 */
function platformLines(
  platforms: Array<{ platform: string; status: string; error?: string | null }>,
): string | null {
  if (platforms.length === 0) return null;
  return platforms
    .map((p) => {
      const label = p.platform.charAt(0).toUpperCase() + p.platform.slice(1);
      return p.status === "published"
        ? `${label} — published`
        : `${label} — failed${p.error ? `: ${excerpt(p.error, 80)}` : ""}`;
    })
    .join("\n");
}

export async function sendPostPublishedEmail(input: {
  to: string;
  brandName: string;
  captionExcerpt: string;
  platforms: Array<{ platform: string; status: string; error?: string | null }>;
  url: string;
}) {
  await send(
    input.to,
    `Post published — ${input.brandName}`,
    <NotificationEmail
      preview={`Your ${input.brandName} post is live`}
      heading="Your post is live"
      intro={`A scheduled ${input.brandName} post was published${
        input.captionExcerpt ? `: “${excerpt(input.captionExcerpt, 80)}”` : "."
      }`}
      quote={platformLines(input.platforms)}
      ctaLabel="View posts"
      ctaUrl={input.url}
      footer={`You’re receiving this because of your notification settings in ${APP_NAME}. Manage them under Settings → Notifications.`}
    />,
  );
}

export async function sendPostFailedEmail(input: {
  to: string;
  brandName: string;
  captionExcerpt: string;
  platforms: Array<{ platform: string; status: string; error?: string | null }>;
  url: string;
}) {
  await send(
    input.to,
    `Post failed to publish — ${input.brandName}`,
    <NotificationEmail
      preview={`A ${input.brandName} post failed to publish`}
      heading="A post failed to publish"
      intro={`A scheduled ${input.brandName} post could not be published${
        input.captionExcerpt ? `: “${excerpt(input.captionExcerpt, 80)}”` : "."
      } It needs attention before it can go live.`}
      quote={platformLines(input.platforms)}
      ctaLabel="Review failed post"
      ctaUrl={input.url}
      footer={`You’re receiving this because of your notification settings in ${APP_NAME}. Manage them under Settings → Notifications.`}
    />,
  );
}

/**
 * Account-disconnected alert (F3 → F5 reconnect UX). Audience: org owners/
 * admins (accounts are their §7 responsibility), each filtered by their
 * notification toggle.
 */
export async function sendAccountDisconnectedEmail(input: {
  to: string;
  brandName: string;
  platform: string;
  handle: string;
  reason?: string | null;
  url: string;
}) {
  const platformLabel =
    input.platform.charAt(0).toUpperCase() + input.platform.slice(1);
  await send(
    input.to,
    `${platformLabel} account disconnected — ${input.brandName}`,
    <NotificationEmail
      preview={`@${input.handle} disconnected from ${input.brandName}`}
      heading="A social account was disconnected"
      intro={`The ${platformLabel} account @${input.handle} connected to ${input.brandName} has been disconnected. Scheduled posts targeting it can’t publish until it’s reconnected.`}
      quote={input.reason ? excerpt(input.reason) : null}
      ctaLabel="Reconnect account"
      ctaUrl={input.url}
      footer={`You’re receiving this because of your notification settings in ${APP_NAME}. Manage them under Settings → Notifications.`}
    />,
  );
}

export async function sendMentionEmail(input: {
  to: string;
  brandName: string;
  mentionedByName: string;
  commentExcerpt: string;
  url: string;
}) {
  await send(
    input.to,
    `${input.mentionedByName} mentioned you — ${input.brandName}`,
    <NotificationEmail
      preview={`${input.mentionedByName} mentioned you in a comment`}
      heading={`${input.mentionedByName} mentioned you`}
      intro={`${input.mentionedByName} mentioned you in a comment on a ${input.brandName} post:`}
      quote={excerpt(input.commentExcerpt)}
      ctaLabel="View comment"
      ctaUrl={input.url}
    />,
  );
}
