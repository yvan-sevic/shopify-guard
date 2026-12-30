import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classifyAppDistribution,
  classifyAppKind,
  detectRepoDistributionFromSignals,
  detectRepoKind,
  detectRepoKindFromSignals,
} from "../src/repo-kind.js";

test("detectRepoKindFromSignals classifies extension-only repo without server framework as extension", () => {
  const kind = detectRepoKindFromSignals({
    pkg: { name: "theme-ext", devDependencies: { "@shopify/cli": "^3.70.0" } },
    toml: 'name = "My Theme Block"\napplication_url = "https://shopify.dev/apps/default-app-home"\n',
    extensions: [{ handle: "theme-extension", type: "theme" }],
  });
  assert.equal(kind, "extension");
});

test("detectRepoKindFromSignals classifies Remix template with placeholder URL and extensions as extension", () => {
  const kind = detectRepoKindFromSignals({
    pkg: { dependencies: { "@shopify/shopify-app-remix": "^3.0.0", "@remix-run/node": "^2.10.0" } },
    toml: 'name = "Theme Shell"\napplication_url = "https://example.com"\n',
    extensions: [{ handle: "theme-extension", type: "theme" }],
  });
  assert.equal(kind, "extension");
});

test("detectRepoKindFromSignals keeps deployed Remix app that also ships a Function as remix", () => {
  const kind = detectRepoKindFromSignals({
    pkg: { dependencies: { "@shopify/shopify-app-remix": "^3.0.0", "@remix-run/node": "^2.10.0" } },
    toml: 'name = "Discount Suite"\napplication_url = "https://discounts.example-app.com"\n',
    extensions: [{ handle: "order-discount", type: "function" }],
  });
  assert.equal(kind, "remix");
});

test("detectRepoKindFromSignals classifies plain Node/Express app without extensions as remix", () => {
  const kind = detectRepoKindFromSignals({
    pkg: { dependencies: { express: "^4.21.0" } },
    toml: null,
    extensions: [],
  });
  assert.equal(kind, "remix");
});

test("classifyAppKind honors explicit kindOverride in both directions", () => {
  const hybridRepo = [{ exists: true, detectedKind: "remix" }];
  assert.equal(classifyAppKind({ kind: null, kindOverride: "extension" }, hybridRepo), "extension");

  const extOnlyRepo = [{ exists: true, detectedKind: "extension" }];
  assert.equal(classifyAppKind({ kind: null, kindOverride: "remix" }, extOnlyRepo), "remix");
  assert.equal(classifyAppKind({ kind: null, kindOverride: null }, extOnlyRepo), "extension");
});

test("detectRepoKind reads shopify.app.toml, package.json, and extensions from disk", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "sg-kind-"));
  try {
    await fs.mkdir(path.join(tmp, "extensions", "checkout-ui"), { recursive: true });
    await fs.writeFile(path.join(tmp, "package.json"), JSON.stringify({ name: "checkout-ext" }));
    await fs.writeFile(
      path.join(tmp, "shopify.app.toml"),
      'name = "Checkout Upsell"\napplication_url = "https://shopify.dev/apps/default-app-home"\n'
    );
    await fs.writeFile(
      path.join(tmp, "extensions", "checkout-ui", "shopify.extension.toml"),
      'name = "checkout-ui"\ntype = "ui_extension"\n'
    );
    const result = await detectRepoKind(tmp);
    assert.equal(result.kind, "extension");
    assert.equal(result.distribution, "custom");
    assert.equal(result.hasExtensions, true);
    assert.equal(result.hasServerFramework, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("detectRepoDistributionFromSignals detects public apps from compliance webhooks or billing", () => {
  assert.equal(
    detectRepoDistributionFromSignals({
      toml: '[[webhooks.subscriptions]]\ncompliance_topics = [ "customers/data_request", "customers/redact", "shop/redact" ]\n',
      serverSource: "distribution: AppDistribution.AppStore",
    }),
    "public"
  );
  assert.equal(
    detectRepoDistributionFromSignals({
      toml: 'name = "SaaS App"\n',
      serverSource: "shopifyApp({ billing: { 'Pro Plan': { amount: 10, interval: BillingInterval.Every30Days } } })",
    }),
    "public"
  );
  assert.equal(
    detectRepoDistributionFromSignals({
      toml: 'name = "Single Merchant App"\n[[webhooks.subscriptions]]\ncompliance_topics = [ "customers/redact" ]\n',
      serverSource: "distribution: AppDistribution.SingleMerchant",
    }),
    "custom"
  );
  assert.equal(
    detectRepoDistributionFromSignals({
      toml: 'name = "Internal Custom App"\n[network_access]\nallowed_sources = []\n',
      serverSource: "distribution: AppDistribution.AppStore",
    }),
    "custom"
  );
});

test("classifyAppDistribution honors explicit override and falls back to scanned repos", () => {
  const publicRepo = [{ exists: true, detectedDistribution: "public" }];
  const customRepo = [{ exists: true, detectedDistribution: "custom" }];
  assert.equal(classifyAppDistribution({ distribution: null, distributionOverride: "custom" }, publicRepo), "custom");
  assert.equal(classifyAppDistribution({ distribution: null, distributionOverride: "public" }, customRepo), "public");
  assert.equal(classifyAppDistribution({ distribution: null, distributionOverride: null }, publicRepo), "public");
  assert.equal(classifyAppDistribution({ distribution: null, distributionOverride: null }, customRepo), "custom");
});
