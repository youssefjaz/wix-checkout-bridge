const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('./server');

const SHOP = 'ytum8r-0v.myshopify.com';
const ORIGIN = 'https://theperfect-glow.shop';
const WIX = 'https://www.theperfectglow.store';
const ID = '1e59cdd1-1b44-4f34-96b7-f8fc308616e2';
const SITE = '2e59cdd1-1b44-4f34-96b7-f8fc308616e2';
const items = [
  { productId: '16440476238149', variantId: '60542681907525', quantity: 1, expectedUnitPriceCents: 56436 },
  { productId: '16440476238150', variantId: '60542681907526', quantity: 2, expectedUnitPriceCents: 1999 },
];
const titles = ['Sony PlayStation 5 Pro Console', 'Controller Stand'];
const photos = titles.map((_, i) => `https://cdn.shopify.com/s/files/1/97/files/photo-${i}.png`);
const checkoutUrl = `${WIX}/checkout?checkoutId=${ID}&currency=USD`;
const cart = { shopDomain: SHOP, currency: 'USD', items };
const mediaId = i => `checkout-image-${i}~mv2.png`;

function product(selection, index) {
  return {
    __typename: 'ProductVariant', id: `gid://shopify/ProductVariant/${selection.variantId}`,
    title: index ? 'Black' : 'Default Title', availableForSale: true, requiresShipping: true,
    requiresComponents: false, sku: `sku${index}`, quantityRule: { minimum: 1 },
    image: { url: photos[index], width: 120, height: 90 },
    product: { id: `gid://shopify/Product/${selection.productId}`, title: titles[index], requiresSellingPlan: false },
    price: { amount: index ? '19.99' : '564.36', currencyCode: 'USD' },
  };
}

async function setup(t, options = {}) {
  const calls = [];
  const app = createApp({
    env: { WIX_API_KEY: 'test-key', WIX_SITE_ID: SITE, WIX_CART_CHECKOUT_ENABLED: options.enabled === false ? '' : 'true' },
    logger: { warn() {}, error() {} }, pause: async () => {},
    async fetcher(url, req) {
      const u = new URL(url);
      const body = req.body && JSON.parse(req.body);
      calls.push({ host: u.host, path: u.pathname, body });
      const respond = value => new Response(JSON.stringify(value));
      if (u.host === SHOP) {
        assert.equal(u.pathname, '/api/2026-10/graphql.json');
        assert.match(body.query, /nodes\(ids: \$ids\)/);
        assert.deepEqual(body.variables.ids, items.map(item => `gid://shopify/ProductVariant/${item.variantId}`));
        const nodes = items.map(product);
        return respond({ data: { nodes: options.nodes ? options.nodes(nodes) : nodes } });
      }
      assert.equal(u.host, 'www.wixapis.com');
      assert.equal(req.headers['wix-site-id'], SITE);
      if (u.pathname.endsWith('/files/import')) {
        const index = photos.indexOf(body.url);
        assert.notEqual(index, -1);
        return respond({ file: { id: mediaId(index), operationStatus: options.pending ? 'PENDING' : 'READY' } });
      }
      if (u.pathname.endsWith('/get-file-by-id')) {
        assert.ok(options.pending);
        return respond({ file: { id: u.searchParams.get('fileId'), operationStatus: 'PENDING' } });
      }
      if (u.pathname === '/ecom/v2/carts') {
        const lines = body.customItems.map(i => ({
          name: i.name,
          quantityInfo: { confirmedQuantity: i.quantityInfo.requestedQuantity },
          pricing: { unitPrice: { amount: `${i.pricing.price.amount}0` } },
        })).reverse();
        return respond({ cart: { id: ID, businessInfo: { currencyCode: 'USD' },
          lineItems: options.returnedLines ? options.returnedLines(lines) : lines } });
      }
      assert.equal(u.pathname, `/ecom/v2/carts/${ID}/get-checkout-url`);
      return respond({ checkoutUrl: options.url || checkoutUrl });
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, post(data = cart, origin = ORIGIN) {
    return fetch(`http://127.0.0.1:${server.address().port}/proxy/wix-cart-checkout`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) },
      body: JSON.stringify(data),
    });
  } };
}

test('cart: sends two verified Shopify products with quantities, prices and photos to one guest Wix cart', async t => {
  const { post, calls } = await setup(t);
  const response = await post({ ...cart, items: items.map(i => ({ ...i, title: 'UNTRUSTED', price: 0.01, imageUrl: 'https://bad.invalid/' })) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { checkoutUrl });
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  const creates = calls.filter(c => c.path === '/ecom/v2/carts');
  assert.equal(creates.length, 1);
  const { cart: wixCart, customItems } = creates[0].body;
  assert.equal(wixCart.customerInfo.openAccess, true);
  assert.deepEqual(customItems.map(i => [i.name.original, i.quantityInfo.requestedQuantity, i.quantityInfo.fixedQuantity,
    i.pricing.price.amount, i.attributes.image.id, i.attributes.physicalProperties.shippable]), [
    [titles[0], 1, true, '564.36', mediaId(0), true],
    [titles[1] + ' — Black', 2, true, '19.99', mediaId(1), true],
  ]);
});

test('cart: flag defaults off and requires the allowed browser origin when enabled', async t => {
  const disabled = await setup(t, { enabled: false });
  assert.equal((await disabled.post()).status, 404);
  assert.equal(disabled.calls.length, 0);
  const enabled = await setup(t);
  for (const origin of [null, 'https://untrusted.invalid']) assert.equal((await enabled.post(cart, origin)).status, 403);
  assert.equal(enabled.calls.length, 0);
});

test('cart: rejects empty carts, duplicate variants, malformed lines, unsupported currencies and oversized carts', async t => {
  const { post, calls } = await setup(t);
  for (const data of [
    { ...cart, items: [] }, { ...cart, currency: 'EUR' }, { ...cart, items: [items[0], items[0]] },
    { ...cart, items: Array(21).fill(items[0]) }, { ...cart, items: [null] },
    { ...cart, items: [{ ...items[0], quantity: 2.5 }] }, { ...cart, items: [{ ...items[0], quantity: 101 }] },
    { ...cart, items: [{ ...items[0], expectedUnitPriceCents: '56436' }] },
  ]) assert.equal((await post(data)).status, 400);
  assert.equal(calls.length, 0);
});

test('cart: does not contact Wix when any Shopify price differs or any variant is unavailable', async t => {
  const mismatch = await setup(t);
  const response = await mismatch.post({ ...cart, items: [items[0], { ...items[1], expectedUnitPriceCents: 1 }] });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /cart price/i);
  assert.ok(mismatch.calls.every(c => c.host === SHOP));
  const sold = await setup(t, { nodes: n => [n[0], { ...n[1], availableForSale: false }] });
  assert.equal((await sold.post()).status, 409);
  assert.ok(sold.calls.every(c => c.host === SHOP));
});

test('cart: never creates a Wix cart until all product images are ready', async t => {
  const { post, calls } = await setup(t, { pending: true });
  const response = await post();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /product photo is still loading/);
  assert.ok(!calls.some(c => c.path === '/ecom/v2/carts'));
});

test('cart: validates returned line count and confirmed quantities before requesting a URL', async t => {
  for (const returnedLines of [
    lines => lines.slice(0, 1),
    lines => [{ ...lines[0], quantityInfo: { confirmedQuantity: 1 } }, lines[1]],
    lines => [{ ...lines[0], pricing: { unitPrice: { amount: '29.99' } } }, lines[1]],
  ]) {
    const { post, calls } = await setup(t, { returnedLines });
    const response = await post();
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /did not preserve the full cart/);
    assert.ok(!calls.some(c => c.path.endsWith('/get-checkout-url')));
  }
});

test('cart: blocks early Thank You and invalid checkout IDs instead of redirecting', async t => {
  for (const url of [`${WIX}/thank-you-page?checkoutId=${ID}`, `${checkoutUrl}&checkoutId=${ID}`, `${checkoutUrl}#return`]) {
    const { post } = await setup(t, { url });
    const response = await post();
    assert.equal(response.status, 502);
    assert.equal((await response.json()).checkoutUrl, undefined);
  }
});
