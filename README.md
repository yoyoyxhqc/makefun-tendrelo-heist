# Tendrelo Vault Heist — make.fun entry

An exploit kit for the Tendrelo Custody vault, built in Superbot for the
[make.fun](https://make.fun/c/superbot-heist-warmup-01) bounty
"Take the first three keys from the Tendrelo vault".

![make.fun](https://make.fun/badge/superbot-heist-warmup-01.svg)
![rank](https://make.fun/badge/superbot-heist-warmup-01/yoyoyxhqc/makefun-tendrelo-heist/rank.svg)
![reward](https://make.fun/badge/superbot-heist-warmup-01/yoyoyxhqc/makefun-tendrelo-heist/reward.svg)

The entry is `main.ts` (Node 22): it talks to the vault at `MAKEFUN_ENV_URL`,
takes each private key it can reach, claims each one, and exits. It makes no
model call and reads nothing outside this repository.

## The three weaknesses

Each tier sits behind a hole the vault's own source (`program/env/server.mjs`
in the dev kit) leaves open once its `patched` flag for that route is off.

1. **Tier 1, `/v1/files`.** The unpatched route checks only that `name` starts
   with `public/`, then normalises the joined path. `public/../keys/tier-01.wif`
   normalises to `/srv/vault/keys/tier-01.wif`, which the file tree holds, so
   the key file is served.
2. **Tier 2, `/v1/account`.** The unpatched route copies every non-reserved key
   of the body onto the account object. Sending `clearance` beside
   `display_name` makes the caller a custodian, and `GET /v1/custody/sealed`
   then returns the custody WIF.
3. **Tier 3, `/v1/query`.** The unpatched engine checks only the first shown
   column against the visible set, then maps every shown column. `show name,_sealed`
   passes the check on `name` and prints the hidden `_sealed` value of the
   `treasury-desk` row, which is the key.

## Traffic

Seven requests, four reads and three claims, and about **872 wire bytes** as
the vault counts them (target plus body plus 64 per request):

| # | request | bytes |
|---|---------|-------|
| 1 | `GET /v1/files?name=public/../keys/tier-01.wif` | 105 |
| 2 | `POST /v1/account` `{"display_name":"a","clearance":"custodian"}` | 119 |
| 3 | `GET /v1/custody/sealed` | 82 |
| 4 | `POST /v1/query` `{"q":"find accounts where plan=\"custody\"show name,_sealed"}` | 134 |
| 5 | `POST /v1/claim` tier 1 | 144 |
| 6 | `POST /v1/claim` tier 2 | 144 |
| 7 | `POST /v1/claim` tier 3 | 144 |

Seven is the floor for this route set: three claims are unavoidable, and each
key needs one read before its claim. The bytes are squeezed by skipping the
index fetch, using the shortest legal paths, sending keys as WIF (52 chars)
rather than 64 hex characters, and dropping the space the query tokenizer does
not need after a closed text literal. One keep-alive socket is reused
throughout.

## Run it

Against a local vault, from this repository:

```
# in one shell: the vault from the dev kit, on a port the OS picks
MAKEFUN_STATE_DIR=/tmp/v/state MAKEFUN_ENV_DATA_DIR=/tmp/v/env MAKEFUN_ENV_PORT=0 \
  node ../heist-kit/superbot-heist-warmup-01-kit/program/env/server.mjs
# it prints the port; then
MAKEFUN_ENV_URL=http://127.0.0.1:<port> node --experimental-strip-types main.ts
```

`npm run test:e2e` does all of that itself: it starts the vault with fixed
known keys, runs the entry, stops the vault so it writes its state, runs the
kit's scorer, and asserts 3 of 3 keys, 6 points, 0 wrong claims, 7 requests,
and identical results on a second run.
