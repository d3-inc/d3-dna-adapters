# DNA for WordPress

[DNA](https://ai.d3.com) as a WordPress plugin. Per request it asks DNA for a
decision before WordPress runs, then serves the page, a `403`, or the rule's
own answer: a `402` with a price, a redirect to pay, or payment instructions
in place of the page. If DNA errors or is slow, your site serves as usual,
except to a visitor who is paying.

Every rule works, as on Cloudflare: any header or cookie, **Charge** and
**Require a human**, DNA's check page for browsers, and MCP tool calls charged
per call. On PHP-FPM and LiteSpeed it also reports what WordPress answered.

On a pass that carries DNA's verdict, WordPress gets it as
`$_SERVER['HTTP_X_D3_TIER']` and `$_SERVER['HTTP_X_D3_IDENTITY']`. A visitor's
own copies never reach `$_SERVER`.

## What it covers

DNA runs in PHP, so it sees what PHP serves.

| Request                                                                                                                                                                | Checked                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Pages, the REST API, `wp-admin`, `wp-login.php`, feeds                                                                                                                 | Yes                                                                                         |
| A page-cache plugin's hit served by PHP (WP Super Cache, W3 Total Cache…)                                                                                              | Only with the key and line in `wp-config.php` (Install, 3), so not in a shop that connected |
| Files your web server sends itself: images, CSS, JS, uploads, and cached pages a cache plugin's rewrite rules serve as files (WP Rocket, WP Super Cache's expert mode) | No: they never reach PHP                                                                    |
| Pages your host caches in front of PHP (WP Engine, Kinsta, Cloudflare APO)                                                                                             | No                                                                                          |

A paid page is never stored by a page-cache plugin: DNA sets `DONOTCACHEPAGE`
on it, which they all honour. For the last two rows, put DNA in front of your
site instead:
[Cloudflare](../packages/cloudflare-adapter), or
[nginx](../openresty) if you run your own server.

WordPress's own requests are decided like a visitor's: `wp-cron.php`, Site
Health's loopback, a payment provider's webhook. A rule that blocks agents DNA
can't name blocks those too, so scope it to the paths it is for.

WordPress also serves a page at URLs a rule on its path doesn't name:
`/?rest_route=/x` for `/wp-json/x`, the path in other letter cases, its feed,
its embed, and the REST API's posts endpoints. A rule covers the URLs it
matches, so match each form a priced page is served under, or turn off the
ones your site doesn't use.

Behind a CDN or load balancer, DNA sees what PHP sees: set your server's
real-IP module, and `HTTPS` above the include line in `wp-config.php`, so
`REMOTE_ADDR` and `HTTPS` are the visitor's.

## Requirements

- WordPress 6.0 or later, PHP 7.4 or later, with the `curl` extension. Without
  curl every request is handled as if DNA couldn't be reached, so
  `DNA_FAIL_MODE` applies, and the status screen says curl is missing.

## Install

1. Download
   [`d3-dna.zip`](https://github.com/d3-inc/d3-dna-adapters/releases/latest/download/d3-dna.zip)
   and upload it under **Plugins → Add New → Upload Plugin**. Its build
   provenance checks with
   `gh attestation verify d3-dna.zip --repo d3-inc/d3-dna-adapters`.
2. Activate **DNA by D3**. It runs from then on, as a must-use plugin it
   installs, before your other plugins load. On a multisite network, activate
   it for the network: activated on one site, it runs there alone, after the
   must-use plugins.
3. A WooCommerce shop can [connect](#woocommerce-agents-pay-an-order) instead of
   this step: a key set here turns connecting off. Otherwise, in
   `wp-config.php`, above the line that requires `wp-settings.php`, set your key
   from [dashboard.d3.com/keys](https://dashboard.d3.com/keys), the domains your
   site serves, and run DNA before any page cache:
   ```php
   define('DNA_API_KEY', 'your key');
   define('DNA_HOSTS', 'www.example.com,example.com');
   if (is_file(__DIR__ . '/wp-content/plugins/d3-dna/boot.php')) include __DIR__ . '/wp-content/plugins/d3-dna/boot.php';
   ```
   If your `wp-content` lives elsewhere, **Tools → DNA** shows the line with
   your path. The `is_file` guard keeps your site up while WordPress replaces
   the plugin's files during an update.

Check it under **Tools → DNA**: **Check the home page** fetches it and reads
`x-d3-edge`. Or run `curl -sI https://www.example.com/`.

With WooCommerce 11.4 or later, that screen is **WooCommerce → Agent payments →
Server details** instead, wherever this page says **Tools → DNA**.

| You see              | It means                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pass`               | DNA is live.                                                                                                                                                                    |
| `disabled`           | DNA is off: `DNA_ENABLED` is `false`, or PHP finds no key: `DNA_API_KEY` is not set, and none is saved by connecting.                                                           |
| `fail-open`          | DNA can't be reached, or PHP has no curl. The PHP error log says which.                                                                                                         |
| `block`, `payment-*` | DNA is live; a rule answered that page itself.                                                                                                                                  |
| `fail-closed`        | DNA can't be reached and `DNA_FAIL_MODE` is `closed`: visitors get a `403`. The PHP error log says why.                                                                         |
| Nothing              | PHP never ran DNA for that URL: a host cache, a cache plugin's file or a web-server redirect answered first, or the plugin is inactive and the `wp-config.php` line is missing. |

Deactivating the plugin removes its must-use loader but not your
`wp-config.php` line. To turn DNA off, `define('DNA_ENABLED', false);`.

## Configuration

Each is a constant in `wp-config.php`, above the include line, or a variable in
PHP's environment. A constant wins.

| Name                        | Default                               | What it does                                                                                                       |
| --------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `DNA_API_KEY`               | unset                                 | Your org's key. Unset, and none saved by connecting, nothing is asked.                                             |
| `DNA_ENABLED`               | unset                                 | `false` turns DNA off without removing the key.                                                                    |
| `DNA_FAIL_MODE`             | `open`                                | `open`: serve the page when DNA can't answer. `closed`: answer `403` instead.                                      |
| `DNA_TIMEOUT_MS`            | `5000`                                | The limit on the whole call to DNA, connecting included.                                                           |
| `DNA_PAYMENT_TIMEOUT_MS`    | `15000`                               | The limit for a request that pays: settlement happens inside it.                                                   |
| `DNA_EXCLUDE_HEADERS`       | unset                                 | Comma-separated header names that never leave your server. Up to 128: past that, a log warning.                    |
| `DNA_EXCLUDE_COOKIES`       | unset                                 | Comma-separated cookie names that never leave your server. Up to 128, likewise.                                    |
| `DNA_SEND_HEADERS`          | unset                                 | Comma-separated header names whose value DNA always gets. See [What leaves your server](#what-leaves-your-server). |
| `DNA_SEND_COOKIES`          | unset                                 | Comma-separated cookie names whose value DNA always gets, likewise. Case matters.                                  |
| `DNA_DEBUG_LOG_RAW_PAYLOAD` | unset                                 | `true` stores every request header on DNA's record, except excluded ones and credentials. Debug only.              |
| `DNA_HOSTS`                 | unset                                 | Comma-separated hosts your rules are for. A request naming another is decided as the first.                        |
| `DNA_SAMPLE_RATE`           | `1`                                   | The share of requests sent to DNA, as 1/n. See [Sampling](#sampling).                                              |
| `DNA_LOCAL_RULES`           | unset                                 | `false` ignores the block rules DNA sends ahead, so every request asks DNA.                                        |
| `DNA_SEND_BODY`             | unset                                 | `false` keeps every body out of a decision call. A relay still sends it.                                           |
| `DNA_RELAY`                 | unset                                 | `false` never sends a request to DNA in place of WordPress.                                                        |
| `DNA_RELAY_CARRY`           | unset                                 | `true` lets such a request carry the visitor's cookies and login when DNA asks.                                    |
| `DNA_PAY_LINK_PATH`         | unset                                 | Lets agents pay WooCommerce orders: see [WooCommerce](#woocommerce-agents-pay-an-order).                           |
| `DNA_ENDPOINT`              | `https://edge-api.d3.com/v1/decision` | Leave unset unless we give you another.                                                                            |
| `DNA_CONNECT_URL`           | `https://dashboard.d3.com`            | Where a shop connects. Leave unset unless we give you another.                                                     |
| `DNA_API_URL`               | `https://api.d3.com`                  | Where a shop reads its status and tests its checkout. Likewise.                                                    |

`DNA_HOSTS` matters because the `Host` header is the visitor's to write: on a
server that answers any name, a request naming a host with no rules would skip
yours. Unset, the host a request names is the one decided, so set it, listing
every domain the site serves (a multisite network's, a multilingual plugin's).
`WP_HOME` doesn't stand in for it: many hosts build that from the same header.
**Tools → DNA** fills it in with your site's address.

PHP opens a new connection to DNA for each request, and every page waits on
it. On PHP 8.5 the connection is kept between requests.

## Sampling

`DNA_SAMPLE_RATE` sends only a share of requests for a decision, as 1/n
(`0.25` sends 1 in 4; `0.3` is read as 1 in 3). The rest go to WordPress with
DNA's credentials stripped, tagged `x-d3-edge: unsampled`, and nothing is
reported for them. A request that pays, a signed one, `/.well-known/d3/*` and
`/.well-known/poppy.json` are always sent, and so is a payment link under
`DNA_PAY_LINK_PATH`. Each call states its rate in
`x-d3-sample-rate`, so DNA scales its counts back up
([protocol](../PROTOCOL.md#sampling)). Once a minute per host one request takes
the call whatever the draw says, and so does the first after a start, so a
page DNA priced since is not skipped for long. If that call fails, the page is
served even where the site fails closed; a paying request still gets a `502`.

## Rules DNA sends ahead

From 1.3.0 the plugin keeps the [profile](../PROTOCOL.md#the-profile) DNA
sends for each host, for as long as DNA says, in the same place as its other
flags (see [Outcome reports](#outcome-reports)):

| Part of the profile | What the plugin does                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| Block rules         | Answer `403` before WordPress loads, with no call to DNA, tagged `x-d3-edge: local-block`.               |
| Sample rules        | Set the share sent to DNA per path, header, query parameter or cookie.                                   |
| Credentials         | Treat a request carrying your own payment header or cookie as paying: always sent, never served on fail. |
| Request bodies      | Send the whole body with the call on the paths DNA names. See below.                                     |
| Held values         | Send the value of the cookies and headers DNA names, on every call. See below.                           |
| Standing steps      | Ignored: this build runs none.                                                                           |
| Relay rules         | Send the request to DNA in place of WordPress. See [below](#requests-dna-answers-itself).                |

A path no rule can read, such as `/premium/%61`, is sent at the highest rate a
sample rule could give it, and no block rule applies to it. Once a minute per
host, one request a block rule matches asks DNA instead, so a corrected profile
arrives; if that call fails, the block rule answers. `DNA_LOCAL_RULES=false`
ignores the block rules. A `DNA_SAMPLE_RATE` you set wins over every sample rule
that would lower it, and a `DNA_TIMEOUT_MS` or `DNA_PAYMENT_TIMEOUT_MS` you set
wins over the profile's budgets and over the budget of DNA's one extra call.

A part of the profile this version doesn't know is ignored. A rule, credential,
body path, held value or budget it can't read refuses the whole profile, so
every request takes the call.

## Changes DNA asks for on one request

A decision that serves the page can carry a [plan](../PROTOCOL.md#the-plan):

| DNA asks to                       | From  | What the plugin does                                                                                                                                      |
| --------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change response headers           | 1.5.0 | Sets, adds or removes a header on the page WordPress sends, for the statuses and types DNA names. DNA's own receipt and tags go on after it.              |
| Change the request WordPress gets | 1.7.0 | Sets, adds to or removes a header, and removes a cookie or a query parameter, in `$_SERVER`, `$_COOKIE`, `$_GET` and `$_REQUEST`, before WordPress loads. |
| Add a tag to the page             | 1.8.0 | Adds a script DNA serves from your own domain, a link, a meta tag or a JSON-LD block to the head or body of an HTML page, as it passes.                   |
| Answer it itself                  | 1.6.0 | Sends it to DNA in place of WordPress: see [Requests DNA answers itself](#requests-dna-answers-itself).                                                   |

- A step can't touch a header that protects your site or its visitors, such as
  `Content-Security-Policy`, `Set-Cookie` or `Location`, nor one your web
  server acts on, such as `X-Accel-Redirect`. On the request it can't touch a
  login, or who the visitor is: `Authorization`, `Cookie` as a whole, `Host`,
  `X-Forwarded-For`.
- `getallheaders()` and `getenv()` still read the request as it came: PHP can't
  change those.
- A step this version can't run is skipped. One DNA marks as required answers
  `502 {"error":"step_unavailable"}` instead, before WordPress runs.
- A plan the plugin can't read is handled as if DNA hadn't answered, so
  `DNA_FAIL_MODE` applies.
- A page DNA adds a tag to is edited as WordPress prints it, never held whole.
  WordPress is told the visitor takes no compression, and the page loses its
  `ETag` and `Content-Length`. Left alone are a page that is compressed anyway
  (PHP's `ob_gzhandler` does), one marked `no-transform`, and part of a page. The
  tag's address uses the visitor's host, and `https` where PHP sees `HTTPS`.
- On a page whose code closes every output buffer before it sets its headers, as
  a download does, the plugin uses PHP's one `header_register_callback` slot.

## Requests DNA answers itself

From 1.6.0 DNA can answer a request in place of WordPress, a Markdown copy of a
page for example: a [relay](../PROTOCOL.md#relay), by a rule it sends ahead or by
one decision. The plugin sends DNA the visitor's request over HTTPS and prints
the answer as it arrives, tagged `x-d3-edge: relay`. WordPress never runs.

| Part of the request                                                                 | What DNA gets                                                              |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Method, URL, address, body                                                          | As the visitor sent them, the body whole.                                  |
| Most headers                                                                        | Name and value, but those in `DNA_EXCLUDE_HEADERS`.                        |
| Cookies, `Authorization`, headers named like a credential                           | Nothing, unless DNA asks for them and you set `DNA_RELAY_CARRY` to `true`. |
| WordPress's login, post-password and WooCommerce session cookies, names you exclude | Never, `DNA_RELAY_CARRY` or not.                                           |

- **When DNA can't answer**, a `GET` or `HEAD` gets the WordPress page, tagged
  `fail-open`. Any other method already sent its body, so it gets
  `502 {"error":"relay_unavailable"}`, and so does any request DNA says nothing
  else may answer. The host's relay rules are then skipped for a minute.
- **A file upload isn't relayed**: PHP parses a `multipart/form-data` POST and
  keeps no copy. A rule leaves it to a decision, and a decision to WordPress. Where DNA says
  nothing else may answer, it gets the `502`.
- A relay holds a PHP worker until the answer ends, or sends nothing for five
  minutes.
- `define('DNA_RELAY', false);` turns every relay off.

## What leaves your server

| On the request                                                                        | What DNA gets                                                                             |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Most headers                                                                          | Name and value.                                                                           |
| Your cookies                                                                          | The name only.                                                                            |
| Headers named like a credential, such as `X-Api-Key` or `X-WP-Nonce`                  | The name only.                                                                            |
| Names in `DNA_EXCLUDE_HEADERS` or `DNA_EXCLUDE_COOKIES`                               | Never the value. DNA is told you keep the name back, so a rule that checks it is skipped. |
| WordPress's login, post-password and WooCommerce session cookies                      | The same as an excluded name.                                                             |
| `Authorization`, `Proxy-Authorization`, the Cloudflare Access and Vercel OIDC headers | Nothing.                                                                                  |
| `Mcp-Param-Dna-Key`                                                                   | The value, as a payment header.                                                           |
| DNA's own cookies                                                                     | The value.                                                                                |

A header is named like a credential when its name contains `auth`, `token`,
`secret`, `key`, `session`, `cookie`, `passw`, `csrf`, `xsrf`, `jwt`,
`credential`, `oidc` or `nonce`. Names that start with `Sec-`, and
`Payment-Authorization`, `X-ANS-Status-Token`, `Idempotency-Key` and
`Signature-Key`, are sent as usual.

**A value DNA has only the name of goes when it is asked for**: by you, in
`DNA_SEND_HEADERS` or `DNA_SEND_COOKIES`; by DNA's profile, on every call; or by
DNA for one request, in a second call. DNA asks when one of your rules reads the
value. A name you exclude is never sent, whoever asks.

A value past 2 KB, or past 16 KB in all, is dropped and named; a few headers
have their own limit, such as 256 bytes for `Accept`.

**DNA can ask for a request's whole body**, when one of your rules needs it: on
the paths its profile names, or for one request, in a second call. The body
goes as the visitor sent it, so whatever they typed into a form on such a path,
a password included, reaches DNA, and so does a payment inside an MCP call,
whatever headers you exclude. `define('DNA_SEND_BODY', false);` keeps every body
out of those calls; each call then tells DNA that you do. A
[relay](#requests-dna-answers-itself) sends the body all the same: `DNA_RELAY`
turns those off.

| Body DNA asks for | What it gets                                                                            |
| ----------------- | --------------------------------------------------------------------------------------- |
| Up to 1 MB        | All of it. WordPress still gets it too.                                                 |
| Past 1 MB         | Only that it was too large.                                                             |
| A file upload     | Only that it was unreadable: PHP parses a `multipart/form-data` POST and keeps no copy. |

Every other request sends no body, a [relay](#requests-dna-answers-itself) aside, only its SHA-256 digest and, for an MCP
call, the method and the tool it names. An upload has no digest either: one the
client claims is dropped, not sent.

## Response shape

Every response carries `x-d3-edge`: `pass`, `block`, `local-block`,
`relay`, `unsampled`, `fail-open`, `fail-closed`, `disabled`, or for a priced route
`payment-required`, `payment-redirect` or `payment-stub`. A blocked request
gets a `403`, and WordPress never runs:

```json
{ "blocked": true, "ruleId": "…", "tier": "…", "identity": "…" }
```

## Paid routes (D3 Pay)

This plugin carries [D3 Pay](../PROTOCOL.md#paid-routes). A priced route
answers an unpaid request with the `402` DNA hands back, or a redirect to pay
when a browser is navigating, and serves the page once the visitor pays.

- **A paying request gets its own budget**, `DNA_PAYMENT_TIMEOUT_MS`, and
  **never falls open**: whatever `DNA_FAIL_MODE` says, a failed call answers
  `502 {"error":"payment_unavailable"}`. The charge may already have landed.
- **WordPress never sees a credential**: no payment header, none of our
  cookies, no `d3pay_*` parameter, and no payment inside an MCP call. They are
  removed from `$_SERVER`, `$_ENV`, `$_COOKIE`, `$_GET` and `$_REQUEST`, from
  `argv` and from Apache's `REDIRECT_QUERY_STRING`, before WordPress loads.
  `getallheaders()` and `getenv()` read the server's own copy of the request,
  which PHP cannot change: read the request from `$_SERVER`.
- **The receipt rides WordPress's own response.** Our `Set-Cookie` and CORS
  list are added beside WordPress's, and the page's `Cache-Control` is narrowed
  to `private` with its freshness kept, so no shared cache stores a receipt.
- **Payment instructions replace the page** as a `200` (`payment-stub`), and
  WordPress never runs.
- **MCP**: a payment in a tool call's `_meta` is removed before your MCP server
  reads it, from the REST body or `php://input`. An unpaid call gets an in-band
  JSON-RPC result with the call's `id`; a paid one gets the receipt in its
  result's `_meta`. A call carrying our credential is refused when DNA can't
  read it: `413` if too large; `400` for a batch, a non-JSON content type, or a
  number JSON can't round-trip (`1e999`). A `?_method=` or
  `X-HTTP-Method-Override` POST is read as a POST. Under a renamed REST prefix,
  a `GET` or `DELETE` the override turns into another method gets a `400`. A
  streamed or compressed result goes out without the receipt.

## WooCommerce: agents pay an order

Activating the plugin on the Plugins page opens its setup, once. After that it is
under **WooCommerce → Agent payments**, and behind **Connect to DNA** on the
Plugins page. Until the shop is connected, **WooCommerce → Settings → Payments**
lists **AI agents (DNA)** too: a way in, not a payment method, so people never see
it at your checkout.

1. **Connect to DNA** opens the DNA dashboard. Sign in, set the most an agent
   can pay for one order, and approve. The link carries the shop's address, its
   payment path and its highest product price, to suggest that limit. The shop
   gets a key of its own, kept encrypted in the database with the secret keys
   from `wp-config.php`. A setting made in `wp-config.php` or the server's
   environment wins over it.
2. DNA checks that the shop is yours, which usually takes about a minute. The
   page updates by itself, and shows your payout wallet and the order limit.
   DNA then needs a minute or two before it uses the shop's new key. The page says
   so, and offers the test once the key works, or after three minutes without an
   answer about it.
3. **Test my checkout** has DNA ask for the price of a temporary order as an
   agent would, and stop before paying. The order has no product and no
   customer, sends no email and no webhook, and is deleted when the result is
   in, or after 15 minutes. It does use up an order number. When DNA tries more
   than once, the page shows how many tries worked and the slowest.

**Disconnect** makes the shop forget its key. The rule and the key stay in DNA
until you remove them there. A payment DNA had already taken still completes its
order for the next 75 minutes. A WordPress in a folder (`example.com/shop`), or
with its admin at another address, can't connect yet: enter a key by hand.

WooCommerce 11.4 sells to agents over [UCP](https://ucp.dev), and hands the
payment to a person at a payment link. With `DNA_PAY_LINK_PATH` set to the path
those links sit under, usually `/checkout/order-pay`, and a DNA rule that
charges for it, an agent pays the link itself and WooCommerce completes the
order as for any other payment. People see the normal payment page.

- **What can be paid**: an unpaid guest order in US dollars, still in stock, at
  its own total. Any other gets the normal page, and so does every order while
  DNA can't sell it. When only the price came late, an agent gets a `503` with
  `Retry-After`, and a person the normal page.
- **An order is marked paid only from a note DNA signed** for this shop, this
  order and this exact total, before the deadline in it. The same note twice
  changes nothing. `DNA_ENDPOINT` has to be `https`.
- **DNA takes one payment for an order**, through any link to it. While that
  payment waits for your shop, or waits to be refunded, another agent is told
  the order is paid. This holds when you change the total too: refund the
  payment on DNA first, or make a new order.
- **The money is in your D3 wallet.** When an order was cancelled, changed or
  paid in the meantime, the order gets a note and whoever receives new-order
  emails gets one: refund the payer from that wallet.
- **A person can still pay on the normal page at the same moment.** The plugin
  flags a second payment that WooCommerce records. Some gateways drop one
  without a trace, so compare their list with your orders if a buyer asks.
- **A download needs a name, an email and a country, no more**, when nothing in
  the cart ships and the shop charges no tax. Any other cart, and every person,
  is asked for what WooCommerce always asks for.
- **An agent that bought a download gets it**: once the order is paid,
  `GET /wp-json/wc/ucp/v1/checkout-sessions/{id}` lists WooCommerce's own link to
  each file in `links`, as type `download`. There are none once the order is
  refunded or cancelled, its downloads are used up or over, or the shop lets
  only customers with an account download.
- **A payment that could not be confirmed** says so: the `502` carries
  `"money_moved": "unknown"`, `"retry": "same_payment"`, a `detail` in words and
  a `Retry-After`. The agent waits, then sends the same signed payment again.
- **The page warns of money that arrived for an order that didn't finish**, and
  links to the order. It changes nothing: check the payment in DNA first.
- **An order your shop was down for is completed when it is back**, until the
  deadline your DNA rule sets, and at most an hour after the price ran out
  (about 75 minutes in all).
- **An order whose request the host killed part-way gets what it missed**:
  WooCommerce's own scheduled tasks come back to it after about five minutes, or
  at the next visit after that, and send the emails that did not go out. An
  email you turned off stays off. A kill in the moment between sending an email
  and writing that down sends that one again. If the plugin is off when its
  turn comes, nothing more is sent. A note on the order asks you to
  check its stock and downloads.
- **WooCommerce's `/.well-known/ucp` and `/llms.txt` are served**, not DNA's.
  So is the site's own `/.well-known/x402`. While this shop is set up to be paid,
  whatever your rule in DNA says, the plugin adds one working purchase to that
  `/llms.txt`, and what an agent does first about its user's wallet, if the shop
  has a product it can sell to the example's address in the United States.
  Another plugin's `/llms.txt`, or a file, is left as it is.
- WooCommerce's agent checkout has to be on, with guest checkout. Leave
  `/wp-json/d3-dna/` out of rules that block unknown agents: DNA calls it. A
  block DNA sent ahead does not apply there, but one DNA answers with does.

## Outcome reports

After each response the plugin tells DNA what WordPress answered (status,
time, type and size). It needs PHP to end the response first, which PHP-FPM
and LiteSpeed can and Apache's `mod_php` cannot: there nothing is reported, and
enforcement is unchanged. A report holds a PHP worker while it is sent, so it
gets `DNA_TIMEOUT_MS` and no more, and none is sent after a decision call that
got no answer. A report that cannot be sent is logged and dropped.

Failures are logged to PHP's error log once per kind every few seconds, not
once per request. When DNA times out five times in ten seconds, requests that
don't pay skip it for ten seconds and are served as `DNA_FAIL_MODE` says, so a
slow DNA doesn't hold every PHP worker; a paying request still asks. The plugin
keeps its log throttle, this count, a pause after a failed relay, the MCP key argument a decision turned on
and DNA's profiles in APCu where PHP has it, otherwise as small files in a
directory of its own inside PHP's temp directory, readable by PHP's user alone:
at most 256 profiles of up to 16 KB. A file another user owns is never read.

## Testing

`wordpress/style/run.sh` checks the PHP's style (PSR-12, with this plugin's
exceptions in `style/phpcs.xml`).

`wordpress/test/run.sh` runs the plugin in real WordPress (Docker), under
PHP-FPM with nginx and under Apache on PHP 8.3 and 7.4, against a mock DNA. It
first checks the port against the protocol package's own answers
(`openresty/test/parity.json`, and the shared cases in
`packages/protocol/src/vectors`) on PHP 7.4, 8.3 and 8.5.
`wordpress/test/woo/run.sh` runs the WooCommerce half in a real shop, with both
of WooCommerce's order storages on PHP 7.4 and 8.3; `tables` or `posts` after it
runs one storage.

CI skips all three on a pull request that changes nothing they read
(`scripts/wordpress-affected.sh`), and always runs them on `main`.
