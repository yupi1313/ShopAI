# Albert Heijn connector notes

Recon done 2026-09-16 from the server (Nuremberg, DE IP). AH's mobile API
answers from the DE box, so the connector runs there fine. This is the
private `Appie` mobile API; treat it as unofficial and fail gracefully.

## Auth

- **Anonymous token** (enough for search and product detail):
  `POST https://api.ah.nl/mobile-auth/v1/auth/token/anonymous`
  body `{"clientId":"appie"}` →
  `{ access_token, refresh_token, expires_in }` (verified; `expires_in`
  about 604800 s = 7 days).
- **Member login** is an OAuth code flow. The human opens, in their own
  browser:
  `https://login.ah.nl/secure/oauth/authorize?client_id=appie&redirect_uri=appie://login-exit&response_type=code`
  logs in with their AH account + password, and is redirected to
  `appie://login-exit?code=<CODE>` (a URL the phone/desktop cannot open, so
  they copy it). The bot then exchanges it:
  `POST https://api.ah.nl/mobile-auth/v1/auth/token`
  body `{"clientId":"appie","code":"<CODE>"}` (path verified: a bogus code
  returns 400 "Incorrect request send by client", so the endpoint is live).
  **The bot never sees the password.**
- **Refresh:** `POST https://api.ah.nl/mobile-auth/v1/auth/token/refresh`
  body `{"clientId":"appie","refreshToken":"<RT>"}` (per community clients;
  verify on first real refresh).

Required headers on every call: `x-application: AHWEBSHOP`, an app-like
`user-agent` (e.g. `Appie/8.22.3 Model/phone Android/13`), and
`authorization: Bearer <token>`.

## Read endpoints (verified with the anonymous token)

- **Search:** `GET /mobile-services/product/search/v2?query=<q>&size=<n>&page=<p>`
  → `{ products: [...], page: { totalElements } }`. Verified: "melk" → 908
  results. Per-product fields we map:
  `webshopId` (numeric id), `title`, `brand`, `salesUnitSize` (e.g. "1,5 l"),
  `priceBeforeBonus`, `currentPrice`, `unitPriceDescription`, `isBonus`,
  `bonusStartDate`, `bonusEndDate`, `bonusMechanism`, `orderAvailabilityStatus`
  (`IN_ASSORTMENT` etc.), `isOrderable`, `availableOnline`, `images`,
  `mainCategory`, and crucially **`isPreviouslyBought`** — a per-member flag
  we can use for matching even before we import full order history.
- **Product detail:** `GET /mobile-services/product/detail/v4/fir/{webshopId}`
  → `{ productId, productCard, tradeItem, properties, disclaimerText }`
  (verified 200).

## Basket target: the AH shopping list

The online-order basket endpoints are not cleanly reachable; the robust,
AH-sanctioned path is the app's own shopping list ("Mijn lijst"):

- **Read:** `GET /mobile-services/shoppinglist/v2/items` → `{ id, items: [],
  storeNumber, ... }` (verified 200; with an anonymous token you get an
  anonymous list, with a member token the family's real list).
- **Write:** `PATCH /mobile-services/shoppinglist/v2/items` — verb verified
  (wrong body returns 400 "Failed to read request", not 404/405). The exact
  body was not nailed anonymously; **finalise it during the first member
  login** by reading the app's own request or trial with the member token.
  The connector isolates this in one method (`shoppingListAdd`) so only that
  method changes.

Flow: the bot fills the shopping list; the family opens the AH app where the
list is already there and turns it into a basket with one tap, then pays.
Same "bot fills, human pays" boundary; no payment data ever touches the bot.

## Purchase history (for brand learning)

- `/mobile-services/v1/receipts` and several guessed receipt paths returned
  404 with the anonymous token. Receipts are member-only and the path needs
  confirming **with a member token** during login. Fallback that already
  works today: `isPreviouslyBought` on search results plus our own
  `purchases` table filled from what the family marks bought and, later, the
  receipts endpoint once its path is confirmed.
- `POST /mobile-services/order/v1/orders` exists (GET → 405) but is for
  placing orders and is out of scope: the bot never checks out.

## Rate / etiquette

Cache search per query ~1 h and product detail ~1 day; one request at a
time per token; back off on 429. Probe AH gently: this is a private API and
heavy anonymous probing is what gets an IP throttled.

## Login gotcha found 2026-09-16 (important)

Driving the OAuth login in a **desktop browser does not yield the code.** AH's
login is a Next.js app: `/secure/oauth/authorize?...redirect_uri=appie://login-exit`
302s to `/login?...`, and after a successful email+password+**SMS MFA** login the
API returns `{"nextPage":"ingelogd"}` and the page shows "Je bent al ingelogd" —
it never performs the `appie://login-exit?code=...` redirect, because the custom
`appie://` scheme is only handled by the real Appie mobile app. Re-hitting the
authorize endpoint with the session cookie still bounces to the login form
(`fetch(..., redirect:"manual")` returns an opaqueredirect whose Location JS
cannot read). Repeated attempts risk an account lockout and re-trigger SMS.

**Working method to obtain the code:** on a phone (ideally without the Appie app
installed), open the authorize URL in a mobile browser, log in, and when the
browser offers to open the app, cancel and copy the `appie://login-exit?code=...`
link. Paste it to the bot via `/store ah`. It is a one-time step; refresh keeps
the session afterwards.

**To investigate for a smoother flow:** whether the `/login/api/login/mfa`
success response (mobile flow) can be made to return the code directly; or a
headless login against `login.ah.nl/login/api/login` + `/mfa` capturing the
final authorize `Location`. Not attempted further to avoid lockout.

## Basket writes through GraphQL (found 2026-09-17)

The REST shopping-list write (`PATCH /mobile-services/shoppinglist/v2/items`)
stays gated (every body shape answers 400; do not retry those). The way in is
AH's **GraphQL API**, which the website uses for its own basket:

- Captured in a real browser on www.ah.nl (anonymous session, quantity
  stepper "+" on a search result): `POST https://www.ah.nl/gql` with headers
  `x-client-name: ah-products`, `x-client-platform-type: Web`,
  `x-require-member: true`, body
  `{"operationName":"basketItemsUpdate","variables":{"items":{"quantity":1,"id":159760,"description":null}},"query":"mutation basketItemsUpdate($items: [BasketMutation!]!) { basketItemsUpdate(items: $items) { ...basketMutation } } ..."}`.
  `id` is the webshopId, `quantity` is the **absolute** new quantity. The
  result carries the basket: `result { itemsInList { id quantity }
  externalItems { id quantity } itemsInOrder { id isClosed originCode product
  { id } quantity allocatedQuantity } summary { price { priceBeforeDiscount
  priceAfterDiscount totalPrice discount { amount formattedV2 } } quantity
  isCancellable shoppingType deliveryDate } notes { description } }`.
- www.ah.nl/gql is fenced by Akamai (403 from the server and from any
  non-browser client), **but the same API is served on the mobile host:
  `POST https://api.ah.nl/graphql`** accepts the app bearer token
  (`query member { memberLoginState }` answers with the anonymous token) and
  is reachable from the box. Introspection is disabled.
- A basket has three kinds of lines: **`itemsInList { id quantity }` are the
  normal basket lines (id = product id)**, `itemsInOrder` are lines already
  in an open order (`product { id }`), `externalItems` are non-AH items.
  The family's real basket (read live from the box with the member token
  on 2026-09-17: 103 units, €369.67) sits entirely in `itemsInList`; a
  query that only selects `itemsInOrder` sees an empty basket. `totalPrice`
  is under `summary.price`, not `summary`.
- The connector now has `AhClient.graphql()`, `basket()` (query root field
  `basket`, verified read-only with both the anonymous and the member
  token) and `basketItemsUpdate()`; the store
  capability exposes `basket_add`, `basket_plan` (dry run) and
  `basket_fill_from_list` behind the confirm gate when `AH_BASKET_WRITE` is
  on (default). Quantities are read first and added to, because the
  mutation sets absolute values.
- **The mutation is verified on `api.ah.nl/graphql` (2026-09-17)**, run
  against a throwaway anonymous basket from the box with exactly the
  headers and body the connector sends: the document validates, the input
  type `BasketMutation` is `{id, quantity, description}` (an unknown field
  is rejected before execution), and executing it added AH Spaghetti
  (159760) ×1 for €0.69, confirmed by a re-read. Semantics checked the
  same way: **quantities are absolute** (setting 3 after 1 gives 3, not
  4), several products go in one call, **quantity 0 removes the line**,
  and `summary.price.totalPrice` updates. `result.__typename` is `Basket`,
  lines are `BasketItemProduct { id quantity }` with `id` = product id.
  **Verified on the family's real basket with the member token on
  2026-09-17 10:40 UTC** through the deployed connector (`/tmp/write-ah.mjs`
  on the box: add one unit, verify, restore): 66 lines / 103 units /
  €369.67 → add AH Spaghetti ×1 → 67 / 104 / €370.29 (re-read confirmed)
  → quantity 0 → back to 66 / 103 / €369.67 (re-read confirmed), 283 ms
  per mutation. The self-test can be re-run with
  `docker compose --env-file ../.env exec -T server node --input-type=module -e "$(cat /tmp/write-ah.mjs)"`
  from `/opt/shopai/app`. `AH_BASKET_WRITE=false` remains as a kill switch
  only.

## Purchase history (found 2026-09-18)

The old REST receipts endpoint (`/mobile-services/v1/receipts`) is gone
(404 from the gateway). AH serves purchase history on the same GraphQL API
(`api.ah.nl/graphql`, member token), plus one REST detail endpoint. Field
names taken from the community schema dump in
[appie-go](https://github.com/gwillem/appie-go) and verified live:

- **In-store receipts (kassabonnen):**
  `query FetchPosReceipts($offset: Int!, $limit: Int!) { posReceiptsPage(pagination: {offset: $offset, limit: $limit}) { pagination { totalElements } posReceipts { id dateTime totalAmount { amount } } } }`
  → the family had **325 receipts** on 2026-09-18, newest 2026-09-16.
  `query FetchReceipt($id: String!) { posReceiptDetails(id: $id) { id total { amount } discountTotal { amount } transaction { store dateTime } products { id quantity name price { amount } amount { amount } weight { amount unit } } discounts { type name amount { amount } } } }`
  → lines carry a **till product id** and a till abbreviation ("CAMP
  KWARK"). `query Convert { p0: productConvertId(sourceId: 853221) … }`
  maps till ids to webshop ids (853221 → 407975); the importer then
  fetches the product once to get the real title.
- **Online orders:**
  `query OrderFulfillments($status: FulfillmentStatus!) { orderFulfillments(status: $status) { result { orderId statusDescription shoppingType transactionCompleted closingDateTime totalPrice { totalPrice { amount } } delivery { method slot { date } } } } }`
  with `status: ALL` (`CLOSED`/`OPEN` also exist; other values are
  rejected) → 10 orders back to 2025-12. Lines:
  `GET /mobile-services/order/v1/{orderId}/details-grouped-by-taxonomy`
  → `groupedProductsInTaxonomy[].orderedProducts[]` with `quantity`,
  `allocatedQuantity` and full `product` (webshopId, title, brand,
  salesUnitSize, images).
- **Importer** (`capability-store/src/purchases.ts`): newest-first,
  stops at the first page that is already stored, 250 ms between calls;
  receipts → `purchases` (channel `store`, external id = receipt id) and
  `purchase_items`; orders → channel `online`, external id `order:<id>`.
  Real titles are resolved in batches of ≤300 lookups per run and the
  till abbreviations rewritten. Runs 30 s after boot and every 6 h
  (`startPurchaseSync`), or on demand via the `purchases_sync` tool.
- **Tools:** `purchase_history(query, days)` (per-product counts,
  quantities, spend, last date, per-week rate, recent lines; matches
  name, brand and AH **sub-category** such as "Zwaar bier", falling back
  to the coarse category only when nothing else matches, so "bier" does
  not pull in wine), `purchases_recent`, `spending_summary` (per month,
  in-store vs online). First import on 2026-09-18: 325 receipts
  (2024-07-15 → 2026-09-16) + 10 orders, 4,940 lines, 96 % mapped to
  webshop products, ≈€24,900 of history; the sync takes ~5 min the first
  time and seconds afterwards. The matcher now prefers the product
  bought most often under a name in the last year (`via: "history"`).

## Status

Connector `@shopai/connector-ah` implements: anonymous + member tokens,
refresh, search, product detail, shopping-list read, GraphQL basket read
and write. Search, detail, list-read, member login and the GraphQL basket
read and write (member token, reversible add-and-restore on the family's
basket) are verified live; semantics (absolute quantities, multi-item,
0 = remove) verified on an anonymous basket; `basket_add`, `basket_remove`,
`basket_clear` and `basket_fill_from_list` sit behind the confirm gate.
Receipts path still unknown.

## Egress through the home IP (2026-11-28)

Akamai in front of api.ah.nl refuses a large share of the server's requests
(datacenter IP): a sample of 12 token calls at one per 3 s gave 5 × 403, a burst
of 28 parallel searches gave 100 % 403 (2026-11-21, 2026-11-27). The basement
host (home IP) got 10/10. So the server can send all AH traffic through a TCP
forward that exits at home:

- basement: `ah-tunnel.service` runs `ssh -N -R 172.19.0.1:18443:api.ah.nl:443 ahtunnel@<box>`
  (`deploy/ah-tunnel/basement-setup.sh`);
- box: user `ahtunnel` may only listen on that one address (`permitlisten`, no shell),
  ufw lets the `shopai` docker network reach it (`deploy/ah-tunnel/shopai-setup.sh`);
- server: `AH_TUNNEL=172.19.0.1:18443` makes `@shopai/connector-ah` dial the tunnel
  and run TLS to api.ah.nl through it (`src/transport.ts`). If the tunnel is down
  (connection refused / timeout) the request goes direct and a warning is logged.
