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

    const checkoutUrl = process.env.WIX_CHECKOUT_URL || "";

    if (!checkoutUrl) {
      return res.status(503).json({
        error: "WIX_CHECKOUT_URL is not configured on the bridge server."
      });
    }

    if (checkoutUrl.includes("/thank-you-page")) {
      return res.status(400).json({
        error: "Refusing to redirect to /thank-you-page before payment completion."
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