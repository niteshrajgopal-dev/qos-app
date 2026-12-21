/** Run against a local QOS production build. Staff, stores and payments use disposable fixtures. */
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH ?? "playwright");
const origin = new URL(process.env.QOS_TEST_ORIGIN ?? "http://127.0.0.1:3000");
assert.equal(origin.hostname, "127.0.0.1");
const screenshots = process.env.QOS_TEST_SHOTS;
if (screenshots) mkdirSync(screenshots, { recursive: true });

function fixture(key) {
  const input = JSON.parse(readFileSync("fixtures/storefront-payments/v1/" + key + ".json", "utf8"));
  const current = input.tenantAdmin.read.current;
  const publicPreview = input.public.withPaymentsService;
  const { storefrontPublicId } = current.scope;
  // Simulate a QOS-246 adoption of the original v1 fixtures. Only the
  // adopted branches can accept new checkout attempts.
  current.operator.routeVersion = 3;
  current.operator.providerAccountId = "00000000-0000-4000-8000-00000000001" + (key === "quotes" ? 1 : 2);
  if (key === "quotes") {
    const locations = ["loc_quotes_al_ain_zoo", "loc_quotes_hbz", "loc_quotes_hct"];
    current.scope.authorizedBranches = { mode: "listed", locationPublicIds: locations };
    publicPreview.locations = locations.map(locationPublicId => ({
      locationPublicId, processingOwner: "payments_service", checkoutAvailable: true,
    }));
  }
  for (const location of publicPreview.locations) {
    if (location.processingOwner !== "payments_service") location.checkoutAvailable = false;
  }
  const entries = publicPreview.checkoutCopy.entries;
  return {
    kind: "setup", current, publicPreview, storefrontPublicId, draft: null,
    connection: {
      inboxPath: "/api/webhooks/payments", applicationMatches: true, inboxConfigured: true,
      bindingVersion: 2, serviceName: "qos-sandbox", serviceIdentity: null, applicationId: "Fixture application",
    },
    defaults: {
      button: { ...entries["action.continueToPayment"], maxLength: 40 },
      confirmation: { ...entries["status.succeeded.title"], maxLength: 80 },
      branding: publicPreview.branding,
    },
    history: { draft: null, design: null, route: { by: "Sandbox operator", at: "2026-12-15T10:00:00.000Z" } },
  };
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const seenErrors = [];
function storeName(key) {
  return key === "quotes" ? "Quotes" : "Azur Café";
}
function alignedFixture(key, tenantPublicId) {
  const data = fixture(key);
  data.current.scope.tenantPublicId = tenantPublicId;
  return data;
}
async function walkthrough(key, width, locale) {
  const data = fixture(key);
  const name = storeName(key);
  const scope = data.current.scope;
  const tenantId = "test-" + key;
  const base = "/api/tenants/" + tenantId;
  const otherKey = key === "quotes" ? "azur" : "quotes";
  const other = alignedFixture(otherKey, scope.tenantPublicId);
  const staff = { tenantId, tenantPublicId: scope.tenantPublicId, tenantName: name, role: "administrator" };
  const branch = (publicId, name) => ({ publicId, name, currency: "AED", status: "active", timezone: "Asia/Dubai" });
  // Both fixture stores share the catalogue so a Quotes ↔ Azur switch keeps authorized branches.
  const branches = [
    branch("loc_quotes_al_ain_zoo", "Al Ain Zoo"),
    branch("loc_quotes_hbz", "HBZ"),
    branch("loc_quotes_hct", "HCT"),
    branch("loc_al-warqaa_a8e66638", "Al Warqaa"),
    branch("loc_example_unauthorized", "Outside scope"),
  ];
  const alternate = "stf_second_fixture";
  const store = { internalName: name, status: "active", publicId: data.storefrontPublicId,
    primaryHostname: new URL(data.current.operator.returnUrl).hostname };
  const otherStore = { internalName: storeName(otherKey), status: "active", publicId: other.storefrontPublicId,
    primaryHostname: new URL(other.current.operator.returnUrl).hostname };
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  page.on("dialog", dialog => dialog.message().startsWith("Publish checkout design") ? dialog.dismiss() : dialog.accept());
  await page.addInitScript(value => localStorage.setItem("qos-staff-locale", value), locale);
  page.setDefaultTimeout(8500);
  page.on("pageerror", e => seenErrors.push(e.message));
  let allow = true;
  let rolledBack = false;
  let pending;
  const delayed = new Promise(resolve => { pending = resolve; });
  let stale = false;
  const calls = [];
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (url.origin !== origin.origin) return route.abort();
    if (!path.startsWith("/api/")) return route.continue();
    const send = (json, status = 200) => route.fulfill({ json, status });
    if (path === "/api/staff/me/memberships") return send({ email: "tester@example.invalid", memberships: [staff] });
    if (path === base + "/staff/branch-context") return send({
      baseCurrency: "AED", role: staff.role, branches, defaultSelection: "all", allBranchesAllowed: true, requestedBusinessLabels: [],
    });
    if (path === base + "/storefronts") return send({ storefronts: [
      store, otherStore, { publicId: alternate, internalName: "Second store", status: "active", primaryHostname: "second.example.invalid" },
    ] });
    if (path === base + "/storefronts/" + other.storefrontPublicId + "/payment-settings/setup") {
      return send(other);
    }
    if (path === base + "/storefronts/" + alternate + "/payment-settings/setup") {
      await delayed;
      return send({ ...data, storefrontPublicId: alternate });
    }
    const endpoint = base + "/storefronts/" + store.publicId + "/payment-settings/";
    if (!allow) return send({}, 403);
    if (path === endpoint + "setup" && req.method() === "GET") {
      if (!rolledBack) return send(data);
      const view = structuredClone(data);
      Object.assign(view.current.operator, { processingOwner: "legacy_qos", pilotEnabled: false, routeVersion: 4 });
      view.current.operator.legacyCheckoutReturn.ready = true;
      for (const branch of view.publicPreview.locations) branch.processingOwner = "legacy_qos";
      return send(view);
    }
    if (path === endpoint + "setup/access" && req.method() === "POST") {
      assert.equal(req.postData(), null);
      const read = req.headers()["x-qos-stripe-read"];
      if (read !== undefined) assert.equal(read, "3");
      return send({ ...scope, routeVersion: 3, access: "supported", merchantCard: "enabled", stripeRead: read ? "verified" : undefined });
    }
    if (path === endpoint + "setup/switch" && req.method() === "POST") {
      const change = req.postDataJSON();
      assert.equal(req.headers()["x-qos-route-confirmation"], "new-orders");
      assert.equal(change.action, rolledBack ? "activate" : "rollback");
      assert.equal(change.basis.routeVersion, rolledBack ? 4 : 3);
      assert.equal(change.approvalId, rolledBack ? "activation" : "rollback");
      assert.equal(change.tenant, undefined);
      rolledBack = !rolledBack;
      if (!rolledBack) data.current.operator.routeVersion = 5;
      return send({ ...scope, routeVersion: rolledBack ? 4 : 5,
        processingOwner: rolledBack ? "legacy_qos" : "payments_service" });
    }
    calls.push([req.method(), path]);
    if (path === endpoint + "draft" && req.method() === "PUT") {
      const v = req.postDataJSON();
      if (stale) return send({}, 409);
      data.draft = { tenant: v.tenant, draftRevision: v.expectedDraftRevision + 1, configVersion: 1 };
      data.history.draft = { by: "Sandbox operator", at: "2026-12-16T15:00:00.000Z" };
      return send({ paymentSettings: data });
    }
    if (path === endpoint + "setup" && req.method() === "POST") {
      const { action, basis, expectedDraftRevision } = req.postDataJSON();
      return send({
        approval: action === "check" ? null : { id: rolledBack ? "activation" : "rollback", expiresAt: new Date(Date.now() + 900000).toISOString() },
        kind: "preview", ...scope, ...basis, expectedDraftRevision, action,
        currentOwner: rolledBack ? "legacy_qos" : "payments_service", proposedOwner: action === "rollback" ? "legacy_qos" : "payments_service",
        manifest: { ...data.publicPreview, configVersion: 1 }, issues: [],
      });
    }
    seenErrors.push("Unexpected request " + path);
    return route.abort();
  });
  const btn = name => page.getByRole("button", { name, exact: true });
  const fit = async view => {
    await page.evaluate(() => document.fonts.ready.then(() => true));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, view + " page overflow");
    const over = await page.locator(".qosp-area").evaluate(root => [...root.querySelectorAll("input,button,select,h2,dd,summary")]
      .filter(el => el.offsetWidth && (el.getBoundingClientRect().left < -1 || el.getBoundingClientRect().right > innerWidth + 1))
      .map(el => el.tagName + " " + el.innerText.slice(0, 24)));
    assert.deepEqual(over, [], view);
    if (screenshots) await page.screenshot({ path: join(screenshots, key + "-" + width + "-" + locale + "-" + view + ".png"), fullPage: true });
  };
  async function reach(target) {
    for (let i = 0; i < 44; i++) {
      if (await target.evaluate(el => document.activeElement === el)) return;
      await page.keyboard.press("Tab");
    }
    assert.fail("Control missing from tab order");
  }
  try {
    await page.goto(origin.origin + "/tenants/" + tenantId + "/settings/payments");
    const buttonText = page.getByLabel("Payment button", { exact: true });
    await buttonText.waitFor();
    assert.equal(await page.locator("html").getAttribute("dir"), locale === "ar" ? "rtl" : "ltr");
    assert.equal(await page.locator("html").getAttribute("lang"), locale);
    const picker = page.getByRole("combobox", { name: "Storefront", exact: true });
    await picker.focus();
    await reach(buttonText);
    await buttonText.fill("Pay at " + name);
    await page.keyboard.press("Tab");
    assert.ok(await page.getByLabel("Confirmation title").evaluate(el => document.activeElement === el));
    await page.keyboard.press("Control+a");
    await page.keyboard.type("Receipt confirmed");
    await fit("design");
    await reach(btn("Confirmation"));
    await page.keyboard.press("Space");
    await page.getByRole("heading", { name: "Receipt confirmed" }).waitFor();
    await reach(btn("Save design draft"));
    await page.keyboard.press("Enter");
    await page.getByText(/Design draft saved/).waitFor();
    assert.equal(await buttonText.inputValue(), "Pay at " + name);
    async function expectPreview(title, { configured, checkout }) {
      const preview = page.locator("[data-preview]").filter({ has: page.getByRole("heading", { name: title }) });
      await preview.waitFor();
      if (configured) await preview.getByText("Configured in QOS", { exact: true }).waitFor();
      else assert.equal(await preview.getByText("Configured in QOS", { exact: true }).count(), 0);
      for (const label of checkout) await preview.getByText(label, { exact: true }).waitFor();
      await preview.getByText("Provider access not verified", { exact: true }).waitFor();
      await preview.getByText("Confirm provider authorization in the provider dashboard. Confirm delivery evidence in Payments Studio Event Monitor.", { exact: true }).waitFor();
      assert.equal(await preview.getByText("Payments ready", { exact: true }).count(), 0);
    }
    // This walkthrough's adoption simulation marks non-Payments locations
    // unavailable, so current Azur checkout is Payments Available only. Legacy
    // checkout availability is asserted after simulated rollback / switch-back.
    const paymentsCheckout = ["Available"];
    await btn("Check sandbox setup").click();
    await page.getByText(/Local checks passed/).waitFor();
    await expectPreview("Sandbox configuration", { configured: true, checkout: paymentsCheckout });
    const publish = btn("Publish checkout design");
    await reach(publish);
    await page.keyboard.press("Enter");
    assert.deepEqual(calls.map(([method]) => method), ["PUT", "POST"]);
    await btn("Route & readiness").click();
    await page.getByRole("heading", { name: "Payment readiness" }).waitFor();
    await page.getByText("Configured in QOS", { exact: true }).first().waitFor();
    await page.getByText("Provider access not verified", { exact: true }).first().waitFor();
    assert.equal(await page.getByText("Payments ready", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("combobox", { name: "Branch for checks" }).locator("option").count(), key === "azur" ? 1 : 3);
    const returnUrl = page.getByLabel("Payment complete URL");
    const approved = await returnUrl.inputValue();
    await returnUrl.fill("https://other.example.invalid/checkout/success");
    assert.equal(await publish.count(), 0);
    await btn("Restore approved URLs").click();
    assert.equal(await returnUrl.inputValue(), approved);
    assert.equal(await btn("Check Stripe sandbox access").count(), 0);
    await btn("Check Payments read access").click();
    await page.getByText("Microsoft Entra · manifest read verified").waitFor();
    await page.getByText("Payments lists AED card checkout for this merchant.").waitFor();
    const verified = page.getByText("Stripe sandbox Checkout Sessions read access verified.");
    assert.equal(await verified.count(), 0);
    await btn("Check Stripe sandbox access").click();
    await verified.waitFor();
    await page.getByText("Provider access not verified", { exact: true }).first().waitFor();
    await btn("Preview rollback").focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Rollback preview" }).waitFor();
    assert.ok(await page.getByRole("heading", { name: "Rollback preview" })
      .evaluate(el => document.activeElement.contains(el)));
    await expectPreview("Rollback preview", { configured: true, checkout: paymentsCheckout });
    await fit("route");
    assert.deepEqual(calls.map(([method]) => method), ["PUT", "POST", "POST"]);
    await btn("Roll back new orders to QOS").press("Enter");
    await page.getByText(/Route v4 confirmed/).waitFor();
    await btn("Route & readiness").click();
    await btn("Preview activation").click();
    await page.getByRole("heading", { name: "Activation preview" }).waitFor();
    assert.match(await page.locator('[role="status"]').filter({ hasText: "Activation preview" }).innerText(), /Legacy QOS → Payments/);
    await expectPreview("Activation preview", { configured: false, checkout: ["Legacy checkout available"] });
    await fit("activation");
    assert.deepEqual(calls.map(([method]) => method), ["PUT", "POST", "POST", "POST"]);
    async function openRouteFor(target, previous, { locallyConfigured }) {
      await picker.selectOption(target.publicId);
      await page.getByText(target.primaryHostname).waitFor();
      assert.equal(await picker.inputValue(), target.publicId);
      assert.equal(await page.getByText("Pay at " + previous.internalName).count(), 0);
      assert.equal(await page.getByText(previous.primaryHostname).count(), 0);
      await btn("Route & readiness").waitFor();
      await btn("Route & readiness").click();
      await page.getByText(target.publicId).waitFor();
      assert.equal(await page.getByText(previous.publicId).count(), 0);
      if (locallyConfigured) {
        await page.getByText("Configured in QOS", { exact: true }).first().waitFor();
        await page.getByText("Available", { exact: true }).first().waitFor();
      } else {
        assert.equal(await page.getByText("Configured in QOS", { exact: true }).count(), 0);
        await page.getByText("Legacy checkout available", { exact: true }).first().waitFor();
      }
      await page.getByText("Provider access not verified", { exact: true }).first().waitFor();
      assert.equal(await page.getByText("Payments ready", { exact: true }).count(), 0);
    }
    await openRouteFor(otherStore, store, { locallyConfigured: true });
    await fit("switch-" + otherKey);
    await openRouteFor(store, otherStore, { locallyConfigured: false });
    await btn("Preview activation").click();
    await expectPreview("Activation preview", { configured: false, checkout: ["Legacy checkout available"] });
    await fit("switch-back");
    await btn("Activate Payments for new orders").press("Enter");
    await page.getByText(/Route v5 confirmed/).waitFor();
    await btn("Checkout design").click();
    stale = true;
    await buttonText.fill("Changed elsewhere");
    await btn("Save design draft").click();
    await page.getByRole("alert").filter({ hasText: "Settings changed" }).first().waitFor();
    assert.ok(await btn("Save design draft").isDisabled());
    await btn("Discard changes").click();
    assert.equal(await buttonText.inputValue(), "Pay at " + name);
    assert.ok(await btn("Discard changes").isDisabled());
    await picker.selectOption(alternate);
    assert.equal(await picker.inputValue(), alternate);
    await page.locator('[data-panel-state="loading"]').waitFor();
    assert.equal(await page.getByText(/Sandbox operator/).count(), 0);
    assert.equal(await buttonText.count(), 0);
    await picker.selectOption(store.publicId);
    await buttonText.waitFor();
    pending();
    assert.equal(await buttonText.inputValue(), "Pay at " + name);
    allow = false;
    await btn("Reload store").click();
    await page.locator('[data-panel-state="unauthorized"]').waitFor();
    assert.equal(await buttonText.count(), 0);
    assert.equal(await page.getByText(/Sandbox operator/).count(), 0);
    console.log(key, width, locale, "passed");
  } catch (e) {
    console.error((await page.locator("body").innerText()).slice(-760));
    throw e;
  } finally {
    pending();
    await page.close();
  }
}
try {
  for (const width of [360, 1280]) {
    for (const locale of width === 360 ? ["en", "ar"] : ["en"]) {
      for (const key of ["quotes", "azur"]) await walkthrough(key, width, locale);
    }
  }
  assert.deepEqual(seenErrors, []);
} finally {
  await browser.close();
}
