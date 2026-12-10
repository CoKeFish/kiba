---
title: "Trust score"
description: "What each service's score measures, which data it is computed from, and how to check it yourself against Stellar."
---

# Trust score

In the catalog, every service shows **"Trust N%"**. That number orders the catalog, and assistants (Claude, Cursor) see it too when they look for a service.

This page explains what it measures, which data it is computed from, and how you can **recompute it yourself** without trusting Kiba.

## What it measures

The score is the probability that a paid call to the service **goes well**, estimated cautiously. It comes from three questions:

| Question | What is counted |
|---|---|
| **No claim** | Did the paid call end without an approved refund? |
| **Usefulness** | Did the payer say the result was useful (thumbs up or down)? |
| **Reliability** | Did the service answer without an error? |

Each question starts from a fixed average (what is assumed about a service nothing is known about) and every new data point moves it. For each one the score does not take the average but a **pessimistic value**: the one the service beats 9 times out of 10. The score is the product of the three.

That is why a service with few calls has a moderate score even if everything went well: there is not enough data yet to be sure. The score rises as more distinct clients pay and are satisfied.

:::note[What you will see in the catalog]
- **New**: the service still has fewer than 3 paid calls that count.
- **Trust N%**: the score, with at least 3 paid calls.
- **Many failures**: more than half of its recent calls failed or were refunded.
:::

## What counts and what does not

- **Only paid calls count.** A rating is only valid if that wallet paid for at least one call to the service in the last 12 weeks.
- **One rating per wallet.** If you rate again, the new rating replaces the previous one.
- **Recent data weighs more.** The last 12 weeks count, and every data point weighs half after 30 days.
- **Nobody weighs too much.** A single client has a maximum weight, however many calls they make, and weighs half during their first week with the service. A thousand calls from one wallet weigh no more than three.
- **Publishers do not rate themselves.** The wallet that collects for the service does not count, nor do the wallets Kiba identified as linked to its publisher.
- **A new owner starts from zero.** If the service changes owner, it does not inherit the previous owner's score.

There is a single formula and it is public: the [`score.ts`](https://github.com/CoKeFish/kiba/blob/main/packages/gateway/src/score.ts) file in the repository. It is the same code the catalog uses, it depends on nothing else, and the same data always gives the same number.

## Where each data point comes from

Kiba does not keep this data only in its own database: it writes it to **Stellar**, where anyone can read it.

| Data | Where it is | Who writes it |
|---|---|---|
| Paid calls per wallet and per week | Kiba usage contract | Kiba, in batches, when calls are charged |
| Approved refunds | Kiba usage contract | Kiba, when it approves each claim |
| Ratings (thumbs up or down) | Stellar 8004, reputation registry | **The rater's wallet**, with its own signature |
| Weekly reliability | Stellar 8004, reputation registry | Kiba, once a week |
| Service identity and its owner | Stellar 8004, identity registry | The wallet that owns the service |

Contracts on the Stellar **testnet**:

| Contract | Address |
|---|---|
| Kiba usage contract | `CAB6AANYKKMTEXTSG463CZTLW7ZXKGMDQOW4SFLPPXAYFE4SANCBX3LL` |
| Stellar 8004, identity | `CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH` |
| Stellar 8004, reputation | `CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55` |
| Address Kiba writes with | `GAJCSYRAPRSSPO3OSN2Q4RP2ZSCJQYNAJIB22S6ZTNAJPAAPEC6KP5GT` |

### What Kiba asserts, not the chain

Two data points are Kiba's own assertions, and it is worth knowing:

- **Reliability.** A failed call is not charged, so it leaves nothing on chain. Kiba measures it and publishes the result to Stellar 8004 once a week, together with a public document whose fingerprint is recorded in the transaction. You can check that the number in the score is the one Kiba published and that the document was not changed afterwards, but not the measurement itself.
- **Wallets linked to the publisher.** That the owner wallet does not count is a public rule and can be checked. Any other wallet Kiba marks is Kiba's decision: they are listed in the service's public data so you can see which ones they are.

## A service's data

Every service with a score has a public address, no sign-in needed, with the score and **the exact data** it was computed from:

```
https://api.kiba.tools/v1/reputation/<service>
```

It lists the wallets that paid (with their calls and refunds per week), the current ratings with each one's transaction, the wallets that do not count, and the reliability attestation. It carries no emails or Kiba accounts: only what is already public on Stellar. The list of services with a score is at `https://api.kiba.tools/v1/reputation`.

## Check it yourself

The repository ships a program that does the whole check. It needs no keys, no account and no database: it only reads.

```bash
git clone https://github.com/CoKeFish/kiba.git
cd kiba && npm install
cd packages/gateway
npx tsx scripts/verificar-puntaje.mts <service>
```

With `--todos` it checks every service that has a score. The program prints its results in Spanish.

The program does two separate things:

1. **Recomputes the score** with the repository's formula and the data Kiba publishes. It must give the same number.
2. **Compares every data point with Stellar**: the identity and paid calls in the usage contract, each rating and the reliability attestation in Stellar 8004, and the date of each one in its transaction.

The contract addresses are written in the program: it does not take them from whatever Kiba says.

What it can answer:

| Result | What it means |
|---|---|
| **Coincide** (matches) | The formula gives the same score and the data is on chain. |
| **No coincide** (does not match) | There is a difference, and it says which: for example, calls the chain does not have, or a rating with another date. |
| **Atrasado** (behind) | Everything that could be compared matches, but the chain has newer data. The catalog is recomputed every few minutes; if it is still the same after that, it counts as not matching. |
| **No se pudo verificar** (could not verify) | The network did not answer. It says nothing about the score: try again. |

If Kiba left out a thumbs down, inflated a client's calls, or changed a rating's date to make it weigh more, the program shows it.

## Rating without going through Kiba

Ratings live in Stellar 8004, not in Kiba. You can rate from the dashboard or from your assistant, or write directly to the reputation registry with your wallet. Kiba reads the registry and counts your rating all the same, under the same rules (your wallet must have paid the service).

To count, it must use Kiba's format: tags `kiba` and `utilidad`, value `100` (thumbs up) or `0` (thumbs down), no decimals. If you revoke it in the registry, it stops counting.

## Known limits

- A rating's date comes from its transaction. If Kiba finds a direct rating when its transaction is no longer at hand, it counts it from the week it saw it, and the program says so.
- The score is computed over whole weeks (UTC): it does not change during the week if no new data arrives.
- For now everything runs on the Stellar testnet.
