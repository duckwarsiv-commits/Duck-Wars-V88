# Duck Wars V95 test payments

This patch keeps the existing Stripe Payment Links integration and adds test-only enforcement and safer fulfillment retries. It is a sandbox adapter, not a production payment service. Checkout is disabled by default. No Stripe API key is needed because this service returns existing test Payment Links and uses the Stripe SDK only to verify signed webhooks.

## What changed

- `/api/config`, `/api/me`, `/api/checkout` and `/api/claim` share an explicit `mode: "test", livemode: false, testOnly: true` response contract.
- Checkout requires `DUCK_WARS_ENABLE_TEST_PAYMENTS=true`, a signing secret and a valid configured item. Only exact `https://buy.stripe.com/test_...` links are accepted; live links, other hosts, credentials, extra parameters and fragments fail startup.
- A raw-body Stripe signature is verified before inspecting an event. Both `event.livemode` and `session.livemode` must be explicitly `false`; only `cs_test_...` one-time sessions are accepted.
- The configured Payment Link ID determines the SKU. Session metadata cannot change that mapping. The client reference must be valid and consistent with optional player metadata.
- Paid sessions must have the catalog's exact USD subtotal, no discounts or shipping, and a total equal to the subtotal plus nonnegative tax. Unpaid completion events wait for a paid asynchronous event. This narrow adapter supports tax-exclusive prices or no tax; tax-inclusive prices and configurable quantities need further implementation and testing.
- Entitlements and coin grants are recorded once per Checkout Session. A successful atomic file replacement happens before publishing changes to in-memory state. Failed writes return HTTP 503 without marking fulfillment complete, so webhook retries can recover.
- Corrupt, unreadable or unmarked legacy ledgers fail startup rather than silently resetting purchases. Test storage uses a separate filename and an explicit test schema marker.
- Repeated limited-item purchases by the same owner do not consume another inventory slot. Sold-out events do not silently grant more than the cap; they require investigation. This is not a complete inventory reservation system.

## Configure an isolated test deployment

Keep the real service and its old ledger unchanged while preparing the test deployment. In Render, use a separate test service and a dedicated storage location. Run only one process against this JSON file.

| Variable | Meaning |
| --- | --- |
| `DUCK_WARS_ENABLE_TEST_PAYMENTS` | Defaults to off. Set exactly `true` only after the test configuration is checked. This controls new checkout links; verified outstanding test webhooks can still be fulfilled when it is off. |
| `STRIPE_WEBHOOK_SECRET` | The signing secret for this sandbox's actual `/api/stripe/webhook` endpoint. Keep it in the hosting service's protected settings. A CLI listener has a different secret. |
| `PAYMENT_LINKS_JSON` | Map each enabled canonical SKU to its actual test Payment Link `id` and `url`. Copy both from the same Stripe sandbox. Partial catalogs are supported; missing items stay unavailable. |
| `DUCK_WARS_TEST_STORE_FILE` | Default `data/payments.test.json`. Use a separate test filename containing `test`, on persistent storage if test purchases must survive deployment. |
| `PORT` | Default `10000`. |

`DUCK_WARS_STORE_FILE` is deliberately ignored by this patch, so it cannot accidentally reuse the old payment ledger. `PUBLIC_BASE_URL` and a Stripe secret API key are not used by this Payment Links adapter.

The map shape below contains placeholders, not working payment links:

```json
{
  "ambot": {
    "id": "plink_REPLACE_WITH_ACTUAL_TEST_LINK_ID",
    "url": "https://buy.stripe.com/test_REPLACEWITHACTUALLINK"
  },
  "autofire": {
    "id": "plink_REPLACE_WITH_OTHER_TEST_LINK_ID",
    "url": "https://buy.stripe.com/test_REPLACEWITHOTHERLINK"
  }
}
```

Use the legacy canonical SKU `ambot` for the Aimbot Pass. Its subtotal is USD 0.99. `autofire` is USD 4.00. Each configured link must contain one appropriate product at quantity one, with no optional items, adjustable quantity, promotion codes, shipping charge, Adaptive Pricing or customer-selected amount. The full fixed catalog is in `server.js`.

The service validates the configured link ID against the signed session and checks payment amounts. It does not fetch the Payment Link or its line items from Stripe; manually confirm that each URL and ID belong to the same intended sandbox link and product. Aggregate subtotal validation does not prove that the link contains exactly one intended Price ID: multiple misconfigured line items could add up to the same subtotal. A `configured` or `checkoutEnabled` response means local prerequisites are present, not that a real Stripe end-to-end test has passed.

Configure the test Payment Link return page to the hosted test game. A return-page query parameter must only trigger an entitlement refresh. It must never grant a pass. A downloaded `file://` game needs an explicitly configured HTTPS test API origin; it must not silently contact an old payment server.

The V95 HTML currently specifies the original Render API origin explicitly. The older deployed API has no `/api/config` route, so its 404 response correctly leaves V95 payment actions blocked. This backend patch must be reviewed and deployed to an isolated test service, and the HTML's `duckwars-test-api` meta tag must point to that verified test origin before end-to-end testing. Saving these files or opening a pull request does not deploy them.

### Client contract

- `GET /api/config`: `mode`, `livemode`, `testOnly`, `checkoutEnabled`, `availableItems`, and `identity: "browser-id-test-only"`.
- `GET /api/me` with `X-Duck-Player`: the same test envelope, echoed `playerId`, current `entitlements`, unclaimed `grants`, and `paymentsConfigured`.
- `POST /api/checkout` with `X-Duck-Player` and `{ "item": "ambot", "mode": "test" }`: a test envelope plus `checkoutKind: "payment_link"`, `paymentLinkId`, and the configured `https://buy.stripe.com/test_...` URL with `client_reference_id`. This endpoint does not create a Checkout Session, so it does not return a session ID.
- `POST /api/claim` with `X-Duck-Player` and `{ "grantIds": ["..."], "mode": "test" }`: acknowledges grants for that browser ID and returns the test envelope and echoed `playerId`.
- `POST /api/stripe/webhook`: raw signed Stripe events. Accepts paid `checkout.session.completed` and `checkout.session.async_payment_succeeded` sessions. Failed or unrelated test events do not grant purchases.

Browser IDs and permissive CORS are retained for sandbox compatibility. They are not authentication and do not establish who owns an account.

## Run and verify

```sh
npm install
npm test
npm start
```

Render build: `npm install`. Start: `npm start`. Health endpoint: `/health`.

The local tests use fake Payment Links, local loopback HTTP and signatures generated with a fixture secret through the real Stripe SDK. They make no Stripe API calls and no payments. The 27 passing test cases cover disabled checkout, strict URL configuration, signed fulfillment, mode rejection, SKU and amount checks, invalid signatures, unpaid-to-paid progression, duplicate delivery, claim behavior, persistence failures, restart recovery, corrupt storage and sold-out inventory.

Still run the browser-to-Stripe sandbox checkout tests: successful payment, declined card, completed/canceled 3DS, checkout cancellation, return-page failure, restore after reload, duplicate delivery, refund behavior and iPad/desktop controls. Record evidence for each result. A passing local fixture test does not demonstrate that a deployed webhook endpoint or Stripe account is configured correctly.

## Migration and replay handling

1. Back up the old ledger and identify its payment environment before changing anything. Do not copy it into the new test store: the old file has no trustworthy mode marker.
2. Start this patch with a new, isolated test store and test Payment Links. Existing purchases are not automatically migrated and should not be represented as lost or refunded.
3. To recover a test purchase, verify the original Checkout Session and environment in Stripe, keep its original session ID and player mapping, and resend the original test event only to the intended test endpoint. Do not fabricate paid events or mark old rows as test without verification.
4. A storage failure returns 503. Repair the storage problem and retry the same event; do not delete `fulfilledSessions` to force fulfillment. After a corrupt-store failure, restore a verified backup rather than replacing the file with an empty object.
5. Never merge test and live entitlements. Before production, design and test a documented migration into authenticated, durable account storage.

## Remaining blockers before real transactions

- **Authentication and recovery:** `X-Duck-Player` is a browser-controlled value. Anyone who learns another ID can impersonate it. Use authenticated accounts and authorize every entitlement and claim request; implement account recovery and cross-device restore.
- **Administrative access:** the game client's existing password/admin logic must not authorize real server privileges or paid entitlements. This backend patch does not replace that client-side system; move administrative authorization to authenticated server roles before production.
- **Durable database and wallet:** the JSON store is only suitable for one test process. It has no multi-instance transaction locking or managed backups. Coin balances still live in the game client, so claim delivery and client balance updates are not one transaction. Move purchases, grants and currency into a durable server-controlled database before charging real money.
- **Refunds and disputes:** no automated entitlement revocation or refund handling is implemented. Define and implement the policy and test it, including delayed refund outcomes.
- **Payment Links limits:** an already issued link remains reusable; disabling this API cannot revoke it. Duplicate ownership and finite inventory need a stronger order/reservation workflow. The adapter rejects unexpected totals but does not retrieve and verify individual Stripe Price IDs/line items. Implement that verification before broader catalog changes.
- **Environment and operations:** verify real sandbox event delivery, restart persistence and monitoring. A test event uses real SDK signature verification, but the local suite does not contact Stripe or Render.
- **Business readiness:** the account holder must finish business verification and resolve required tax setup with the correct information. No Florida tax registration number is created or inferred by this patch.
- **Production implementation:** do not enable live transactions by changing a label, relaxing URL checks or copying live secrets into this service. This version intentionally rejects live events and links. Production needs a separately reviewed implementation after the blockers above are resolved and the user authorizes launch.
