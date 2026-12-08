const express = require("express");
const cors = require("cors");
const { setTimeout: sleep } = require("node:timers/promises");

const WIX_API = "https://www.wixapis.com";
const DEFAULT_SHOP = "ytum8r-0v.myshopify.com";
const DEFAULT_STOREFRONT = "https://theperfect-glow.shop";
const DEFAULT_WIX_CHECKOUT = "https://www.theperfectglow.store";
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_CART_LINES = 20;
const VARIANT_FIELDS = `
  __typename id
  ... on ProductVariant {
    title availableForSale requiresShipping requiresComponents sku
    image { url width height altText }
    price { amount currencyCode }
    quantityRule { minimum maximum increment }
    product { id title featuredImage { url width height altText } requiresSellingPlan }
  }
`;
const SHOPIFY_VARIANT = `
  query BridgeProduct($id: ID!) @inContext(country: US, language: EN) {
    node(id: $id) { ${VARIANT_FIELDS} }
  }
`;
const SHOPIFY_CART_VARIANTS = `
  query BridgeCartProducts($ids: [ID!]!) @inContext(country: US, language: EN) {
    nodes(ids: $ids) { ${VARIANT_FIELDS} }
  }
`;

class CheckoutError extends Error {
  constructor(status, message, step, upstreamStatus) {
    super(message);
    this.status = status;
    this.step = step;
    this.upstreamStatus = upstreamStatus;
  }
}

function readConfig(env) {
  const shop = (env.SHOPIFY_SHOP_DOMAIN || DEFAULT_SHOP).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    throw new Error("SHOPIFY_SHOP_DOMAIN must be a myshopify.com hostname.");
  }
  const currency = (env.WIX_CURRENCY || "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("WIX_CURRENCY must be an ISO currency code.");
  const allowedOrigins = (env.ALLOWED_ORIGINS || DEFAULT_STOREFRONT)
    .split(",").map(origin => origin.trim().replace(/\/+$/, "")).filter(Boolean);
  const checkoutOrigin = new URL(env.WIX_CHECKOUT_ORIGIN || DEFAULT_WIX_CHECKOUT);
  if (checkoutOrigin.protocol !== "https:" || checkoutOrigin.username || checkoutOrigin.password) {
    throw new Error("WIX_CHECKOUT_ORIGIN must be an HTTPS Wix storefront origin.");
  }
  return {
    shop, currency, allowedOrigins, checkoutOrigin: checkoutOrigin.origin,
    wixSiteId: (env.WIX_SITE_ID || "").trim(), wixKey: (env.WIX_API_KEY || "").trim(),
    cartCheckoutEnabled: env.WIX_CART_CHECKOUT_ENABLED === "true",
  };
}

function numericId(value, label) {
  const id = (typeof value === "string" || Number.isSafeInteger(value)) ? String(value) : "";
  if (!/^[1-9]\d{0,19}$/.test(id)) throw new CheckoutError(400, `Missing or invalid ${label}.`);
  return id;
}

function parseSelection(body, config) {
  if (!body || Array.isArray(body) || typeof body !== "object") {
    throw new CheckoutError(400, "An item selection is required.");
  }
  if (body.shopDomain !== config.shop) throw new CheckoutError(400, "Unknown Shopify store.");
  if (body.currency !== config.currency) throw new CheckoutError(400, "Unsupported checkout currency.");
  if (body.items !== undefined && (!Array.isArray(body.items) || body.items.length !== 1)) {
    throw new CheckoutError(400, "Use Buy Now with one product variant at a time.");
  }
  const productId = numericId(body.productId, "product ID");
  const variantId = numericId(body.variantId, "variant ID");
  const q = body.quantity ?? 1;
  const quantity = typeof q === "string" && /^[1-9][0-9]{0,2}$/.test(q) ? Number(q) : q;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    throw new CheckoutError(400, "Quantity must be a whole number from 1 to 100.");
  }
  return { productId, variantId, quantity };
}

function parseCartSelection(body, config) {
  if (config.currency !== "USD" || !body || body.shopDomain !== config.shop || body.currency !== config.currency) {
    throw new CheckoutError(400, "This cart checkout is available for this Shopify store in USD only.");
  }
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_CART_LINES) {
    throw new CheckoutError(400, `Checkout with Wix supports 1 to ${MAX_CART_LINES} cart lines.`);
  }
  const seen = new Set();
  return body.items.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new CheckoutError(400, "Invalid cart line.");
    const productId = numericId(item.productId, "product ID");
    const variantId = numericId(item.variantId, "variant ID");
    const { quantity, expectedUnitPriceCents } = item;
    if (seen.has(variantId)) throw new CheckoutError(400, "This cart has duplicate variant lines and cannot be transferred.");
    seen.add(variantId);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      throw new CheckoutError(400, "Cart quantities must be whole numbers from 1 to 100.");
    }
    if (!Number.isSafeInteger(expectedUnitPriceCents) || expectedUnitPriceCents < 0 || expectedUnitPriceCents > 99999999999) {
      throw new CheckoutError(400, "The cart price could not be verified.");
    }
    return { productId, variantId, quantity, expectedUnitPriceCents };
  });
}

function usdCents(value) {
  const match = typeof value === "string" && /^(\d{1,12})(?:\.(\d{1,2})0*)?$/.exec(value);
  return match ? Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0")) : null;
}

function verifyWixLines(cart, customItems) {
  const lines = cart.lineItems;
  if (!Array.isArray(lines) || lines.length !== customItems.length) return false;
  const signature = (name, quantity, price) => JSON.stringify([name, quantity, price]);
  const expected = customItems.map(item => signature(item.name.original, item.quantityInfo.requestedQuantity,
    usdCents(item.pricing.price.amount))).sort();
  const actual = lines.map(line => signature(line?.name?.original, line?.quantityInfo?.confirmedQuantity,
    usdCents(line?.pricing?.unitPrice?.amount))).sort();
  return expected.every((item, index) => item === actual[index]);
}

function shopifyImage(image) {
  if (!image?.url) return null;
  try {
    const url = new URL(image.url);
    if (url.protocol === "https:" && url.hostname === "cdn.shopify.com" && !url.port &&
        !url.username && !url.password && url.pathname.startsWith("/s/files/")) {
      return { ...image, url: url.href };
    }
  } catch {
    // Try the product-level fallback image instead.
  }
  return null;
}

async function requestJson(fetcher, url, options, step) {
  let response;
  try {
    response = await fetcher(url, { ...options, redirect: "error", signal: AbortSignal.timeout(7000) });
    if (response.ok) return await response.json();
  } catch {
    throw new CheckoutError(502, "Checkout provider did not respond. Please try again.", step);
  }
  await response.body?.cancel().catch(() => {});
  throw new CheckoutError(502, "Checkout provider could not start checkout. Please try again.", step, response.status);
}

function createBridge(config, { fetcher = fetch, pause = sleep } = {}) {
  const images = new Map();
  const imports = new Map();

  async function wix(path, method, body, step) {
    return requestJson(fetcher, `${WIX_API}${path}`, {
      method,
      headers: { Authorization: config.wixKey, "wix-site-id": config.wixSiteId,
        "Content-Type": "application/json", Accept: "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, step);
  }

  async function getShopifyData(query, variables) {
    const payload = await requestJson(fetcher, `https://${config.shop}/api/2026-10/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables }),
    }, "shopify-variant");
    if (payload.errors?.length || !payload.data) {
      throw new CheckoutError(502, "Could not verify the Shopify product. Please try again.", "shopify-variant");
    }
    return payload.data;
  }

  function verifyProduct(variant, { variantId, productId, quantity, expectedUnitPriceCents }) {
    const id = `gid://shopify/ProductVariant/${variantId}`;
    if (variant?.__typename !== "ProductVariant" || variant.id !== id ||
        variant.product?.id !== `gid://shopify/Product/${productId}`) {
      throw new CheckoutError(404, "This Shopify product or variant was not found.");
    }
    if (!variant.availableForSale || variant.requiresComponents || variant.product.requiresSellingPlan ||
        !variant.requiresShipping) {
      throw new CheckoutError(409, "This product is not available for this checkout.");
    }
    const { minimum = 1, maximum, increment = 1 } = variant.quantityRule || {};
    if (quantity < minimum || (maximum != null && quantity > maximum) || (quantity - minimum) % increment) {
      throw new CheckoutError(409, "This quantity is not available for the selected variant.");
    }
    const amount = variant.price?.amount;
    if (variant.price?.currencyCode !== config.currency || typeof amount !== "string" ||
        !/^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,2})?$/.test(amount)) {
      throw new CheckoutError(502, "The Shopify product price could not be verified.", "shopify-price");
    }
    if (expectedUnitPriceCents !== undefined && usdCents(amount) !== expectedUnitPriceCents) {
      throw new CheckoutError(409, "A cart price changed or could not be preserved. Refresh your cart and try again.");
    }
    const productTitle = variant.product.title?.trim();
    if (!productTitle) throw new CheckoutError(502, "The Shopify product has no title.", "shopify-title");
    const variantTitle = variant.title?.trim();
    const title = (variantTitle && !/^default title$/i.test(variantTitle) ? `${productTitle} — ${variantTitle}` : productTitle);
    return {
      title: Array.from(title).slice(0, 200).join(""), amount,
      image: shopifyImage(variant.image) || shopifyImage(variant.product.featuredImage),
      sku: variant.sku?.trim().slice(0, 40),
    };
  }

  async function readyWixImage(shopImage) {
    if (!shopImage) return null;
    const key = shopImage.url;
    if (imports.has(key)) return imports.get(key);
    const task = (async () => {
      let file = images.get(key);
      if (!file) {
        const result = await wix("/site-media/v1/files/import", "POST", {
          url: key, filePath: "/shopify-checkout", mediaType: "IMAGE", private: false,
        }, "wix-import-image");
        file = result.file;
        if (!file?.id) throw new CheckoutError(502, "Wix could not import the product photo.", "wix-import-image");
        if (images.size >= 250) images.delete(images.keys().next().value);
        images.set(key, file);
      }
      // Prefer a short wait to sending a checkout with a broken image. A retry reuses the import.
      for (const delay of [350, 700, 1300, 2000]) {
        if (file.operationStatus === "READY" || file.operationStatus === "FAILED") break;
        await pause(delay);
        const result = await wix(`/site-media/v1/files/get-file-by-id?fileId=${encodeURIComponent(file.id)}`,
          "GET", undefined, "wix-image-status");
        if (result.file?.id) {
          file = result.file;
          images.set(key, file);
        }
      }
      if (file.operationStatus === "FAILED") {
        images.delete(key);
        throw new CheckoutError(502, "Wix could not process the product photo.", "wix-image-status");
      }
      if (file.operationStatus !== "READY") {
        throw new CheckoutError(503, "The product photo is still loading. Please try again in a moment.", "wix-image-status");
      }
      const media = file.media?.image?.image;
      return {
        id: media?.id || file.id,
        ...(media?.url || file.url ? { url: media?.url || file.url } : {}),
        // Pass source dimensions explicitly; Wix otherwise stored zero dimensions on the test cart.
        ...(media?.width || shopImage.width ? { width: media?.width || shopImage.width } : {}),
        ...(media?.height || shopImage.height ? { height: media?.height || shopImage.height } : {}),
        ...(shopImage.altText ? { altText: Array.from(shopImage.altText).slice(0, 200).join("") } : {}),
      };
    })();
    imports.set(key, task);
    try { return await task; } finally { imports.delete(key); }
  }

  function requireWixConfig() {
    if (!config.wixKey || !GUID.test(config.wixSiteId)) {
      throw new CheckoutError(503, "Checkout is not configured. Please try again later.", "wix-config");
    }
  }

  async function lineFor(product, quantity, fixedQuantity = false) {
    const image = await readyWixImage(product.image);
    return {
      name: { original: product.title },
      quantityInfo: { requestedQuantity: quantity, ...(fixedQuantity ? { fixedQuantity: true } : {}) },
      pricing: { price: { amount: product.amount } },
      attributes: {
        itemType: { preset: "PHYSICAL" },
        physicalProperties: { shippable: true, ...(product.sku ? { sku: product.sku } : {}) },
        ...(image ? { image } : {}),
      },
    };
  }

  async function openCheckout(customItems, verifyLines = false) {
    const { cart } = await wix("/ecom/v2/carts", "POST", {
      cart: { source: { channelType: "WEB" }, customerInfo: { openAccess: true } }, customItems,
    }, "wix-create-cart");
    if (!GUID.test(cart?.id || "") || cart.businessInfo?.currencyCode !== config.currency) {
      throw new CheckoutError(502, "Wix checkout currency could not be verified.", "wix-cart-currency");
    }
    if (verifyLines && !verifyWixLines(cart, customItems)) {
      throw new CheckoutError(502, "Wix did not preserve the full cart. Your Shopify cart was not changed.", "wix-cart-lines");
    }
    const { checkoutUrl } = await wix(`/ecom/v2/carts/${cart.id}/get-checkout-url`, "POST",
      { currencyCode: config.currency }, "wix-checkout-url");
    let url;
    try { url = new URL(checkoutUrl); } catch { /* handled below */ }
    if (!url || url.origin !== config.checkoutOrigin || url.username || url.password ||
        !/\/checkout\/?$/.test(url.pathname) || url.searchParams.get("checkoutId") !== cart.id) {
      throw new CheckoutError(502, "Wix did not return the expected checkout link.", "wix-checkout-url");
    }
    if (verifyLines) {
      const currencies = url.searchParams.getAll("currency");
      if (url.href.includes("#") || url.pathname !== "/checkout" ||
          url.searchParams.getAll("checkoutId").length !== 1 || currencies.length > 1 ||
          (currencies.length === 1 && currencies[0] !== config.currency) ||
          [...url.searchParams.keys()].some(key => key !== "checkoutId" && key !== "currency")) {
        throw new CheckoutError(502, "Wix did not return the expected checkout link.", "wix-checkout-url");
      }
    }
    return url.href;
  }

  return {
    async checkout(selection) {
      requireWixConfig();
      const id = `gid://shopify/ProductVariant/${selection.variantId}`;
      const { node } = await getShopifyData(SHOPIFY_VARIANT, { id });
      return openCheckout([await lineFor(verifyProduct(node, selection), selection.quantity)]);
    },
    async checkoutCart(selections) {
      requireWixConfig();
      const ids = selections.map(item => `gid://shopify/ProductVariant/${item.variantId}`);
      const { nodes } = await getShopifyData(SHOPIFY_CART_VARIANTS, { ids });
      if (!Array.isArray(nodes) || nodes.length !== selections.length) {
        throw new CheckoutError(502, "Could not verify the full Shopify cart. Please try again.", "shopify-cart");
      }
      const verified = selections.map((selection, index) => verifyProduct(nodes[index], selection));
      const lines = [];
      // Limit simultaneous Wix Media calls and wait for every line before creating a cart.
      for (let start = 0; start < verified.length; start += 4) {
        lines.push(...await Promise.all(verified.slice(start, start + 4)
          .map((product, index) => lineFor(product, selections[start + index].quantity, true))));
      }
      return openCheckout(lines, true);
    },
  };
}

function createApp({ env = process.env, fetcher = fetch, pause = sleep, logger = console } = {}) {
  const config = readConfig(env);
  const { checkout, checkoutCart } = createBridge(config, { fetcher, pause });
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({
    origin: (origin, callback) => callback(null, Boolean(origin && config.allowedOrigins.includes(origin))),
    methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type"],
  }));
  app.use(express.json({ limit: "12kb" }));

  app.get(["/", "/health"], (_req, res) => res.json({ ok: true, service: "wix-checkout-bridge" }));

  function checkoutHandler(selectCheckout, requireOrigin = false) {
    return async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const origin = req.get("Origin");
        if ((origin || requireOrigin) && !config.allowedOrigins.includes(origin)) {
          throw new CheckoutError(403, "This storefront origin is not allowed.");
        }
        if (!req.is("application/json")) throw new CheckoutError(415, "Use application/json.");
        res.json({ checkoutUrl: await selectCheckout(req.body) });
      } catch (err) {
        if (err instanceof CheckoutError) {
          if (err.step) logger.warn("Checkout bridge failed", { step: err.step, upstreamStatus: err.upstreamStatus });
          if (err.status === 503) res.set("Retry-After", "4");
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("Checkout bridge failed", { step: "internal" });
          res.status(500).json({ error: "Could not start checkout. Please try again." });
        }
      }
    };
  }

  app.post("/proxy/wix-checkout", checkoutHandler(body => checkout(parseSelection(body, config))));
  app.post("/proxy/wix-cart-checkout", checkoutHandler(body => {
    if (!config.cartCheckoutEnabled) throw new CheckoutError(404, "Wix cart checkout is not enabled on this bridge.");
    return checkoutCart(parseCartSelection(body, config));
  }, true));

  app.use((err, _req, res, _next) => {
    if (err.type === "entity.too.large") return res.status(413).json({ error: "Checkout request is too large." });
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON." });
    logger.error("Checkout bridge failed", { step: "request" });
    return res.status(500).json({ error: "Could not start checkout. Please try again." });
  });
  return app;
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  createApp().listen(port, "0.0.0.0", () => console.log(`wix-checkout-bridge listening on port ${port}`));
}

module.exports = { createApp };
