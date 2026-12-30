import test from "node:test";
import assert from "node:assert/strict";
import { classifyChangelogAudience, isPublicAppOnlyChangelog, normalizeAppMode } from "../src/feeds.js";
import { classifyDeadlineAudience, loadChangelogDeadlines } from "../src/live.js";

test("normalizeAppMode accepts custom, public, and both, defaulting to custom", () => {
  assert.equal(normalizeAppMode("custom"), "custom");
  assert.equal(normalizeAppMode("PUBLIC"), "public");
  assert.equal(normalizeAppMode(" both "), "both");
  assert.equal(normalizeAppMode(""), "custom");
  assert.equal(normalizeAppMode("invalid"), "custom");
});

test("classifyChangelogAudience separates public-only, custom-only, and shared posts", () => {
  assert.equal(
    classifyChangelogAudience({
      title: "New Shopify App Store submission requirements for public apps",
      description: "Public apps must pass automated review before listing.",
    }),
    "public"
  );
  assert.equal(
    isPublicAppOnlyChangelog({
      title: "Built for Shopify requirements updated for June 2027",
      description: "App Store listing badge requirements.",
    }),
    true
  );
  assert.equal(
    classifyChangelogAudience({
      title: "Merchant organization custom apps are now paused after 180 days of no activity",
      description: "Shopify now pauses API access for custom apps owned by a merchant organization.",
    }),
    "custom"
  );
  assert.equal(
    classifyChangelogAudience({
      title: "Expiring offline tokens for public and custom apps",
      description: "Applies to custom apps and Shopify App Store public apps.",
    }),
    "both"
  );
  assert.equal(
    classifyChangelogAudience({
      title: "REST Admin API gift card customer assignments will require write_customers starting February 1, 2027",
      description: "Applies across all API versions.",
    }),
    "both"
  );
});

test("classifyDeadlineAudience classifies Shopify Security Hub scope column", () => {
  assert.equal(classifyDeadlineAudience("Custom apps"), "custom");
  assert.equal(classifyDeadlineAudience("New custom and merchant-created apps"), "custom");
  assert.equal(classifyDeadlineAudience("Custom storefront apps"), "custom");
  assert.equal(classifyDeadlineAudience("Public apps"), "public");
  assert.equal(classifyDeadlineAudience("Public apps on the Shopify App Store"), "public");
  assert.equal(classifyDeadlineAudience("All apps"), "both");
  assert.equal(classifyDeadlineAudience("All public and custom apps"), "both");
});

test("loadChangelogDeadlines keeps both custom and public deadlines with audience tags", async () => {
  const deadlines = await loadChangelogDeadlines([
    {
      title: "Public app review deadline",
      description: "Public apps on the Shopify App Store must migrate before March 15, 2027.",
      link: "https://shopify.dev/changelog/public-example",
    },
    {
      title: "Custom app IP allowlist required",
      description: "Custom apps must configure an IP allowlist starting January 1, 2027.",
      link: "https://shopify.dev/changelog/custom-example",
    },
    {
      title: "GraphQL Admin API breaking change",
      description: "Required starting February 1, 2027 across all API versions.",
      link: "https://shopify.dev/changelog/shared-example",
    },
  ]);

  assert.equal(deadlines.length, 3);
  assert.equal(deadlines[0].audience, "public");
  assert.equal(deadlines[1].audience, "custom");
  assert.equal(deadlines[2].audience, "both");
});
