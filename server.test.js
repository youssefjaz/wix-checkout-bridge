const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createApp } = require("./server");

const PRODUCT = "16440476238149";
const VARIANT = "60542681907525";
const CART = "1e59cdd1-1b44-4f34-96b7-f8fc308616e2";
const SITE = "2e59cdd1-1b44-4f34-96b7-f8fc308616e2";
const SHOP = "ytum8r-0v.myshopify.com";
const ORIGIN = "https://theperfect-glow.shop";
const WIX = "https://www.theperfectglow.store";
const TITLE = "Sony PlayStation 5 Pro Console – 2TB SSD, Digital Edition, DualSense Controller";
const photo = { url: "https://cdn.shopify.com/s/files/1/97/files/console.png?v=2", width: 1600, height: 1066 };
const media = { id: "local-test-image~mv2.png", url: "https://static.wixstatic.com/media/local-test-image~mv2.png", width: 1600, height: 1066 };
const payload = {
  shopDomain: SHOP, currency: "USD", productId: Number(PRODUCT), variantId: Number(VARIANT),
  price: 0.01, quantity: 2,
  items: [{ id: VARIANT, title: "Default Title", imageUrl: "https://ignored.invalid/wrong.png", price: 0.01, quantity: 2 }],
};

function provider(overrides = {}) {
  const calls = [];
  const respond = (obj, status = 200) => new Response(JSON.stringify(obj), { status });
  async function fetcher(url, opts) {
    const u = new URL(url);
    const body = opts.body && JSON.parse(opts.body);
    calls.push({ host: u.host, path: u.pathname, search: u.searchParams, body, method: opts.method });
    assert.equal(opts.redirect, "error");
    if (u.host === SHOP) {
      assert.equal(u.pathname, "/api/2026-10/graphql.json");
      assert.equal(body.variables.id, `gid://shopify/ProductVariant/${VARIANT}`);
      return respond(overrides.shopifyError || { data: { node: {
        __typename: "ProductVariant", id: `gid://shopify/ProductVariant/${VARIANT}`, title: "Default Title",
        availableForSale: true, requiresShipping: true, requiresComponents: false, sku: "QVZ-000131",
        image: photo, price: { amount: "564.36", currencyCode: "USD" },
        quantityRule: { minimum: 1, increment: 1, maximum: null },
        product: { id: `gid://shopify/Product/${PRODUCT}`, title: TITLE, featuredImage: photo, requiresSellingPlan: false },
        ...overrides.node,
      } } });
    }
    assert.equal(u.host, "www.wixapis.com");
    assert.equal(opts.headers["wix-site-id"], SITE);
    if (u.pathname.endsWith("/files/import")) return respond({ file: { id: media.id, operationStatus: "PENDING" } });
    if (u.pathname.endsWith("/get-file-by-id")) {
      assert.equal(u.searchParams.get("fileId"), media.id);
      const state = typeof overrides.imageStatus === "function" ? overrides.imageStatus() : overrides.imageStatus;
      return respond({ file: { id: media.id, operationStatus: state || "READY", media: { image: { image: media } } } });
    }
    if (u.pathname === "/ecom/v2/carts") return respond({ cart: { id: CART, businessInfo: { currencyCode: overrides.wixCurrency || "USD" } } });
    if (u.pathname.endsWith("/get-checkout-url")) {
      assert.equal(u.pathname, `/ecom/v2/carts/${CART}/get-checkout-url`);
      return respond({ checkoutUrl: overrides.checkoutUrl || `${WIX}/checkout?checkoutId=${CART}` });
    }
    assert.fail("Unexpected provider endpoint");
  }
  return { calls, fetcher };
}

async function start(t, options = {}) {
  const { calls, fetcher } = provider(options.provider);
  const app = createApp({ env: { WIX_API_KEY: "test-key-not-secret", WIX_SITE_ID: SITE, ...options.env },
    logger: { warn() {}, error() {} }, pause: async () => {}, fetcher });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { calls, base, post: (data = payload, origin = ORIGIN) => fetch(`${base}/proxy/wix-checkout`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(data),
  }) };
}

test("Shopify title, selected photo, USD unit price and quantity reach Wix Cart V2", async t => {
  const { calls, post, base } = await start(t);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { checkoutUrl: `${WIX}/checkout?checkoutId=${CART}` });
  assert.equal(calls[1].body.url, photo.url);
  const cart = calls.find(c => c.path === "/ecom/v2/carts").body;
  assert.equal(cart.cart.customerInfo.openAccess, true);
  assert.deepEqual(cart.customItems, [{
    name: { original: TITLE }, quantityInfo: { requestedQuantity: 2 },
    pricing: { price: { amount: "564.36" } }, attributes: {
      itemType: { preset: "PHYSICAL" }, physicalProperties: { shippable: true, sku: "QVZ-000131" },
      image: media,
    },
  }]);
  assert.deepEqual(calls.at(-1).body, { currencyCode: "USD" });
});

test("real variant title appends to product name and fallback photo is imported only once", async t => {
  const { calls, post } = await start(t, { provider: { node: { title: "White", image: null } } });
  const results = await Promise.all([post(), post()]);
  assert.ok(results.every(r => r.status === 200));
  await Promise.all(results.map(r => r.json()));
  assert.equal(calls.filter(c => c.path.endsWith("/files/import")).length, 1);
  assert.equal(calls.find(c => c.path === "/ecom/v2/carts").body.customItems[0].name.original, `${TITLE} — White`);
});

test("rejects unknown origins and invalid request values before contacting providers", async t => {
  const { calls, post } = await start(t);
  for (const [body, origin, status] of [
    [payload, "https://example.com", 403],
    [{ ...payload, shopDomain: "wrong.myshopify.com" }, ORIGIN, 400],
    [{ ...payload, quantity: 2.5 }, ORIGIN, 400],
    [{ ...payload, currency: "EUR" }, ORIGIN, 400],
    [{ ...payload, items: [{}, {}] }, ORIGIN, 400],
  ]) {
    const r = await post(body, origin);
    assert.equal(r.status, status);
    await r.json();
  }
  assert.equal(calls.length, 0);
});

test("rejects the wrong product and cannot create a checkout for a sold-out variant", async t => {
  const a = await start(t);
  const wrong = await a.post({ ...payload, productId: "100" });
  assert.equal(wrong.status, 404);
  await wrong.json();
  assert.equal(a.calls.length, 1);
  const b = await start(t, { provider: { node: { availableForSale: false } } });
  const sold = await b.post();
  assert.equal(sold.status, 409);
  await sold.json();
  assert.equal(b.calls.length, 1);
});

test("returns a retryable error for an unfinished photo without creating a cart", async t => {
  let status = "PENDING";
  const { calls, post } = await start(t, { provider: { imageStatus: () => status } });
  const pending = await post();
  assert.equal(pending.status, 503);
  assert.equal(pending.headers.get("retry-after"), "4");
  await pending.json();
  assert.ok(!calls.some(c => c.path === "/ecom/v2/carts"));
  status = "READY";
  const retry = await post();
  assert.equal(retry.status, 200);
  await retry.json();
  assert.equal(calls.filter(c => c.path.endsWith("/files/import")).length, 1);
});

test("does not provide a link when Wix returns the wrong base currency or destination", async t => {
  for (const options of [{ wixCurrency: "EUR" }, { checkoutUrl: `https://malicious.invalid/checkout?checkoutId=${CART}` }]) {
    const { post } = await start(t, { provider: options });
    const r = await post();
    assert.equal(r.status, 502);
    assert.equal((await r.json()).checkoutUrl, undefined);
  }
});

test("does not expose configuration or create a checkout without Render's Wix credentials", async t => {
  const { calls, post } = await start(t, { env: { WIX_API_KEY: "" } });
  const r = await post();
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: "Checkout is not configured. Please try again later." });
  assert.equal(calls.length, 0);
});
