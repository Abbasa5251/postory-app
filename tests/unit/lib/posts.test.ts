import { describe, expect, it } from "vitest";
import { PLATFORM_CONFIG } from "@/lib/platforms/config";
import {
  emptyPostContent,
  postContentSchema,
  reschedulePostSchema,
  saveDraftSchema,
  schedulePostSchema,
} from "@/lib/validation/posts";

/**
 * Seam B (pure/validation): the composer content schema (C1) — the shape stored
 * in post_versions.content. Per-platform caption limits come from the single
 * source of truth (PLATFORM_CONFIG), not this test.
 */
describe("postContentSchema", () => {
  it("accepts a valid single-platform draft", () => {
    const parsed = postContentSchema.parse({
      targets: ["instagram"],
      variants: { instagram: { caption: "hello" } },
    });
    expect(parsed.targets).toEqual(["instagram"]);
    expect(parsed.variants.instagram?.caption).toBe("hello");
  });

  it("allows an empty caption (a draft may be incomplete)", () => {
    expect(() =>
      postContentSchema.parse({
        targets: ["facebook"],
        variants: { facebook: { caption: "" } },
      }),
    ).not.toThrow();
  });

  it("rejects zero targets", () => {
    const result = postContentSchema.safeParse({
      targets: [],
      variants: {},
    });
    expect(result.success).toBe(false);
  });

  it("dedupes repeated targets", () => {
    const parsed = postContentSchema.parse({
      targets: ["instagram", "instagram"],
      variants: { instagram: { caption: "x" } },
    });
    expect(parsed.targets).toEqual(["instagram"]);
  });

  it("rejects a target with no caption variant", () => {
    const result = postContentSchema.safeParse({
      targets: ["instagram", "threads"],
      variants: { instagram: { caption: "x" } },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a caption over the platform's char limit (per-platform)", () => {
    // Threads (500) is tightest; a 500-char caption is fine on Instagram (2200).
    const caption = "a".repeat(PLATFORM_CONFIG.threads.charLimit + 1);
    const overThreads = postContentSchema.safeParse({
      targets: ["threads"],
      variants: { threads: { caption } },
    });
    expect(overThreads.success).toBe(false);

    const okOnInstagram = postContentSchema.safeParse({
      targets: ["instagram"],
      variants: { instagram: { caption } },
    });
    expect(okOnInstagram.success).toBe(true);
  });

  it("accepts a caption exactly at the platform's char limit (boundary)", () => {
    const caption = "a".repeat(PLATFORM_CONFIG.threads.charLimit);
    const atLimit = postContentSchema.safeParse({
      targets: ["threads"],
      variants: { threads: { caption } },
    });
    expect(atLimit.success).toBe(true);
  });

  it("rejects more attached media than the platform allows (C4)", () => {
    // YouTube caps at 1 attachment (maxAttachments) — two must fail, one is ok.
    const id = (n: number) => `0193f0e0-0000-7000-8000-00000000000${n}`;
    expect(PLATFORM_CONFIG.youtube.media.maxAttachments).toBe(1);
    const over = postContentSchema.safeParse({
      targets: ["youtube"],
      variants: { youtube: { caption: "x", mediaIds: [id(1), id(2)] } },
    });
    expect(over.success).toBe(false);

    const atCap = postContentSchema.safeParse({
      targets: ["youtube"],
      variants: { youtube: { caption: "x", mediaIds: [id(1)] } },
    });
    expect(atCap.success).toBe(true);
  });
});

describe("saveDraftSchema", () => {
  const brandId = "0193f0e0-0000-7000-8000-000000000000";

  it("accepts a create (no postId) with valid content", () => {
    const parsed = saveDraftSchema.parse({
      brandId,
      content: {
        targets: ["linkedin"],
        variants: { linkedin: { caption: "hi" } },
      },
    });
    expect(parsed.postId).toBeUndefined();
    expect(parsed.brandId).toBe(brandId);
  });

  it("accepts an edit (postId present)", () => {
    const postId = "0193f0e0-0000-7000-8000-000000000001";
    const parsed = saveDraftSchema.parse({
      brandId,
      postId,
      content: {
        targets: ["youtube"],
        variants: { youtube: { caption: "hi" } },
      },
    });
    expect(parsed.postId).toBe(postId);
  });

  it("rejects a non-uuid brandId", () => {
    const result = saveDraftSchema.safeParse({
      brandId: "not-a-uuid",
      content: { targets: ["tiktok"], variants: { tiktok: { caption: "" } } },
    });
    expect(result.success).toBe(false);
  });
});

describe("schedulePostSchema / reschedulePostSchema (F1/F2 wall-clock contract)", () => {
  const valid = {
    postId: "b3b8c8a2-1c4d-4b9e-9f2a-7d8e9f0a1b2c",
    date: "2026-07-24",
    time: "09:30",
  };

  it("accepts the wall-clock shape and rejects malformed fields", () => {
    for (const schema of [schedulePostSchema, reschedulePostSchema]) {
      expect(schema.safeParse(valid).success).toBe(true);
      expect(schema.safeParse({ ...valid, postId: "not-a-uuid" }).success).toBe(
        false,
      );
      expect(schema.safeParse({ ...valid, date: "2026/07/24" }).success).toBe(
        false,
      );
      expect(schema.safeParse({ ...valid, time: "9:30" }).success).toBe(false);
    }
  });

  it("reschedule is the same schema as schedule (§4 — one schema per shape)", () => {
    expect(reschedulePostSchema).toBe(schedulePostSchema);
  });
});

describe("emptyPostContent", () => {
  it("is a valid starting point with no targets", () => {
    expect(emptyPostContent()).toEqual({ targets: [], variants: {} });
  });
});
