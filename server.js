const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

function normalizeOrigin(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map(normalizeOrigin)
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      const cleanOrigin = normalizeOrigin(origin);
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(cleanOrigin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
  })
);

app.use(express.json());

app.get("/", (req, res) => {
  res.status(200).json({ ok: true, service: "wix-checkout-bridge" });
});

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, service: "wix-checkout-bridge" });
});

app.get("/admin", (req, res) => {
  res.status(200).json({
    ok: true,
    service: "wix-checkout-bridge",
    message: "Configure environment variables and deploys in Render."
  });
});

async function resolveCheckoutUrl(payload) {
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

    const cleanQty =
      Number.isFinite(Number(quantity)) && Number(quantity) > 0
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
