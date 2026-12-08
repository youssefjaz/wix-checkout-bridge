const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origin not allowed by CORS"));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
  })
);

app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, service: "wix-checkout-bridge" });
});

async function resolveCheckoutUrl(payload) {
  // 1. If your bridge creates a real Wix checkout session via API, return that session's checkout URL here.
  // 2. Otherwise, use WIX_CHECKOUT_URL (e.g. https://www.theperfectglow.store/checkout) and attach query params
  //    or a generated checkoutId if your target flow expects one.
  const baseUrl = (process.env.WIX_CHECKOUT_URL || "https://www.theperfectglow.store/checkout").trim();
  const url = new URL(baseUrl);

  if (payload.productId) url.searchParams.set("productId", String(payload.productId));
  if (payload.variantId) url.searchParams.set("variantId", String(payload.variantId));
  if (payload.currency) url.searchParams.set("currency", String(payload.currency));
  if (payload.quantity) url.searchParams.set("quantity", String(payload.quantity));

  return url.toString();
}

app.post("/proxy/wix-checkout", async (req, res) => {
  try {
    const {
      shopDomain,
      currency = "USD",
      productId,
      variantId,
      price,
      quantity = 1,
      items = []
    } = req.body || {};

    const cleanQty = Number.isFinite(Number(quantity)) && Number(quantity) > 0
      ? Math.floor(Number(quantity))
      : 1;

    const checkoutUrl = await resolveCheckoutUrl({
      shopDomain,
      currency,
      productId,
      variantId,
      price,
      quantity: cleanQty,
      items
    });

    if (!checkoutUrl || checkoutUrl.includes("/thank-you-page")) {
      return res.status(400).json({
        error: "Invalid checkout URL or blocked /thank-you-page redirect."
      });
    }

    return res.status(200).json({
      checkoutUrl,
      received: {
        shopDomain: shopDomain || null,
        currency,
        productId: productId || null,
        variantId: variantId || null,
        price: Number(price) || 0,
        quantity: cleanQty,
        itemCount: Array.isArray(items) ? items.length : 0
      }
    });
  } catch (err) {
    return res.status(500).json({
      error: err && err.message ? err.message : "Failed to initialize checkout."
    });
  }
});

app.listen(PORT, () => {
  console.log(`wix-checkout-bridge listening on port ${PORT}`);
});
