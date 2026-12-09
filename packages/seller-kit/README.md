# @d3-inc/d3-dna-seller-kit

What a seller's backend needs to take DNA checkout payments under the seller-lite contract, with no domain logic. A
seller builds three routes (price, paid, status) and one table keyed on DNA's order id. No DNA API key and no call
back to DNA.

| Call                                                      | Use                                                                                                                                                                                                                             |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifyStamp(token, { issuer, keysUrl, host })`           | Checks DNA's `x-d3-stamp` on the paid route with `jose`: Ed25519, type `dna-stamp+jwt`, issuer, audience, expiry. Returns what was bought (`method`, `path`, `query`) from the stamp, the order, amount, `fulfil_by` and payer. |
| `verifyQuoteCall(token, body, { issuer, keysUrl, host })` | Optional. Checks DNA's `x-d3-quote-auth` on the price route; a seller may ignore that header.                                                                                                                                   |
| `quoteAnswer(price, { expiresAt, ref, title })`           | A price answer. Only the price is required.                                                                                                                                                                                     |
| `quoteRefusal(status, reason)`                            | A refusal before any money moves: 400 to 499 other than 402 and 407.                                                                                                                                                            |
| `usdToCents`, `centsToUsd`                                | Money without floats. A paid amount is never rounded up past a price it falls short of.                                                                                                                                         |
| `createTestIssuer()`                                      | An Ed25519 key that signs DNA-shaped tokens, for a seller's own tests.                                                                                                                                                          |

Read the purchase from the stamp, never from the request line: DNA signs a cleaned path, so `/x/` or `%61` spellings
of a paid request still deliver what was paid for. `verifyStamp` throws `DnaAuthError` (answer 401, record nothing)
or `DnaKeysUnavailableError` (answer 503, record nothing, so a retry can still work).

## Contract check

```bash
npx --package @d3-inc/d3-dna-seller-kit seller-check --serve-only --port 8799
```

serves a fake DNA: its key document at `/.well-known/d3-dna-keys.json` and nothing else. Start the seller with the
printed `DNA_ISSUER` and `DNA_KEYS_URL`. Stop the fake DNA (the check serves the same key on the same port), then from
the same directory, which holds the key in `.seller-check-key.json`, run

```bash
npx --package @d3-inc/d3-dna-seller-kit seller-check --seller http://127.0.0.1:3001 --host api.example.com --price-path /dna/price --status-path '/dna/orders/{order}' --paid-path /renew/example.com --query years=1
```

plays DNA and prints `SELLER_CHECK_OK` when every case passes:

- price: a price for the purchase, and a well formed refusal for a path not for sale (`--unsold-path`, default
  `<paid-path>/not-for-sale`);
- paid: no stamp, an unknown key, another audience, another issuer, a `dna-quote+jwt` typ and an expired stamp each get 401 and record nothing; a good stamp
  is accepted; the same order again, and two copies at once, answer with what was stored; an underpaid stamp, a
  `fulfil_by` 2 seconds away and a stamp for the unsold path each end `failed`; a request line spelled differently
  from the stamp's path (`%XX` for a letter, a trailing slash) is still accepted and delivered;
- status: `pending` or `fulfilled` after acceptance, `fulfilled` once delivered, `failed` with a reason, the same
  answer without `X-D3-Status-Auth`, and 404 for an order never seen, with and without that header.

The check cannot make DNA's keys unreachable for a running seller; the kit's own spec covers that 503.
