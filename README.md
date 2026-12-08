# Shopify → Wix checkout bridge on Render

This service accepts the Shopify product page’s existing **Buy Now** request at `POST /proxy/wix-checkout`. It reads the variant and parent product directly from Shopify using the public Storefront API in the US market. The backend uses the canonical title, variant photo (or product photo), USD price, and availability; it does not trust the amount or display metadata supplied by the browser. It imports the image into Wix Media Manager, creates one shippable item with Wix Cart V2, and asks Wix for the hosted checkout URL. It does not accept customer details, take payments, or create orders.

## Render configuration

Use Node 22, `npm ci` for builds, `npm start` to run, and `/health` as the liveness check. The server binds to Render’s `PORT` automatically.

| Variable | Meaning |
| --- | --- |
| `WIX_API_KEY` | Required. Set this only in Render’s Environment panel. Scope the key to the target Wix site; it needs custom-cart/admin eCommerce and cart-reading permissions, plus Media Manager import and read permissions. |
| `WIX_SITE_ID` | Required. The GUID of the target Wix site. |
| `ALLOWED_ORIGINS` | Comma-separated exact HTTPS storefront origins. Default: `https://theperfect-glow.shop`. A Shopify theme preview on a different origin must be added explicitly. |
| `SHOPIFY_SHOP_DOMAIN` | Optional. Defaults to the current store’s `ytum8r-0v.myshopify.com`. |
| `WIX_CHECKOUT_ORIGIN` | Optional. Exact expected checkout origin; defaults to `https://www.theperfectglow.store`. The legacy `WIX_CHECKOUT_URL` is no longer used to build redirect links. |
| `WIX_CURRENCY` | Optional. Defaults to `USD`. Must match both the Shopify US storefront price and the Wix site’s base currency. This is not a multi-market conversion service. |
| `WIX_CART_CHECKOUT_ENABLED` | Optional, defaults off. Set to `true` only on the Render preview to enable `POST /proxy/wix-cart-checkout` for an unpublished Shopify theme test. |

Never put keys in the Shopify theme, GitHub, or a URL. This bridge creates a temporary Wix cart. Shopify remains the source for product metadata and initial availability; this change does not sync completed orders or decrement Shopify inventory. Shopify’s [Terms of Service](https://www.shopify.com/legal/terms) require Shopify Checkout for sales associated with the Shopify online store. Do not publish this setup for live Shopify sales unless Shopify explicitly authorizes it.

## Verify in a preview, without payment

1. Run `npm ci` and `npm test`. The tests use provider fixtures and do not write anything to Shopify or Wix.
2. Deploy the reviewed branch only to a preview. This repository's `main` branch currently auto-deploys to Render; merging is a deployment action.
3. In a duplicate Shopify theme, locate `.wix-checkout-bridge` and point its `data-bridge-url` at the verified Render service URL instead of Fly.io. Keep the `/proxy/wix-checkout` path. No Shopify payload change is needed.
4. From the PS5 Pro product page, click **Buy Now**. Check that Wix displays the full Shopify title, real console photo, quantity 1, and the price currently shown on Shopify. Test a real variant and the product-photo fallback if available. Do not submit payment for a smoke test.
5. To test the whole cart, set `WIX_CART_CHECKOUT_ENABLED=true` on the Render PR preview only. In the duplicate Shopify theme, add the separate **Checkout with Wix** Custom Liquid section to the **Cart** template. Keep Shopify's standard **Check out** button intact. Use the merchant preview on the allowed Shopify domain, not a public preview share link. Add two different products, test with different quantities, and stop before payment. Do not publish the preview button.

The first request for a photo can take longer while Wix processes the import. If it is not ready in time, checkout returns a retryable message; a retry reuses the pending import as long as the instance is running. For a large catalog or multiple replicas, pre-sync Wix Media IDs and store the mapping persistently instead of relying on the per-instance cache.

## Multi-item preview endpoint

`POST /proxy/wix-cart-checkout` takes JSON `{shopDomain,currency,items:[{productId,variantId,quantity,expectedUnitPriceCents}]}` and returns `{checkoutUrl}`. The route requires an allowed `Origin` header. It accepts 1–20 unique USD variant lines, each with quantity 1–100. The supplied price is a comparison only; Shopify's current price is authoritative. All variants are verified in a single Storefront query, and all Wix line quantities, titles, and unit prices are verified before a checkout URL is returned.

The theme snippet rejects discounts, personalization, subscriptions, notes, and other recognized unsupported data rather than sending an incomplete order. The Wix draft will not reserve Shopify inventory or sync orders. This is an unpaid preview, not a Shopify payment provider.
