# Kiba claim arbitration rules

**Draft v0.1 · 2026-12-23** · [Versión en español](reglas-de-arbitraje.md)

> This document is a draft. The deadlines and the points in sections 7, 9 and 11 may change
> before version 1.0. Section 13 says which parts Kiba already applies today and which are
> still being built.

## 1. What these rules are for

When you pay for a call to a service on Kiba, the publisher does not receive the earnings right
away: they are held for some days in an escrow on Stellar. While they are held, you can file a
claim on that call. These rules say what can be claimed, until when, what evidence counts, how
the publisher answers and how the claim is decided.

Kiba runs today on the Stellar test network (testnet). The money in these calls is not real
money.

## 2. What can be claimed

A call that meets all of these:

1. Your account paid for it. It counts the same whether your assistant made it, your API key
   made it, or you made it from the dashboard.
2. It went to a service published in the Kiba catalog.
3. It was charged and not refunded.
4. The earnings from that call are still held (see the deadlines in section 4).

And for one of these reasons:

| Reason | Example |
|---|---|
| It delivered nothing | The response came back empty or with only an error message, and the call was charged. |
| It delivered something different from what it describes | The service says it translates into English and returned the same text untranslated. |
| It delivered an incomplete or broken response | A file that does not open, a result cut off halfway. |
| The response tries to give orders to your assistant | The text of the response tells the assistant to buy another service or to change your settings. |
| It was charged more than once for the same thing | The same request was charged twice because of a failure in the service. |

## 3. What cannot be claimed

- A call that failed and that Kiba already refunded on its own. If the service does not answer,
  Kiba refunds the money on the spot; there is no need to file a claim.
- A free call.
- A call that already had a claim. There is one claim per call; a second one is rejected.
- A call whose deadline has passed. That claim is rejected.
- The price. The price of each call is shown before you pay for it.
- A payment to an external API made with a web address, outside the Kiba catalog. That payment
  goes straight to the API and Kiba holds nothing: there is nothing to refund from.
- A correct result that was not useful to you. The service has to deliver what it describes; it
  does not answer for what you expected to do with it.

## 4. Deadlines

**To file a claim.** You can file a claim while the earnings from that call are still held. How
long that lasts depends on the publisher:

| Publisher | Days held |
|---|---|
| New | 14 |
| Verified | 3 |
| Trusted | 1 |

The days count from the moment the earnings enter the hold, not from the call. The dashboard
shows, on each call, the date until which you can claim it.

**For the publisher to answer.** 48 hours from the moment the claim appears in their dashboard.

**For Kiba to decide.** 72 hours from the publisher's answer, or from the end of their deadline.

While a claim is open, the earnings from that call are not released, even if their holding days
are over.

## 5. How to file a claim

From the dashboard, on the call you want to claim. You have to choose a reason from section 2
and say what happened, in at least 10 characters and at most 2,000.

You do not need to attach the call: Kiba already has it stored.

## 6. What evidence counts

**It counts:**

- What Kiba stored about the call: what was sent to the service, what the service answered (or
  the error), how much was charged, the date and the time.
- The description and the price of the service at the time of the call.
- What the user says in the claim.
- The publisher's answer and what they explain or show from their own records.
- Other calls to the same service with the same request, if they show that the failure repeats
  or that it happened only once.

**It does not count:**

- Screenshots that contradict what Kiba stored about the call.
- What happened in other calls that were not claimed.
- What the assistant "said" the service would do. The published description of the service is
  what counts.

If the evidence is not enough to know what happened, the claim is decided in favor of the side
backed by what Kiba stored.

## 7. The publisher's answer

When a claim comes in, the publisher sees it in their dashboard with the reason and the call.
They have 48 hours to do one of three things:

1. **Accept** the full refund.
2. **Propose** a partial refund and explain why.
3. **Not accept** and explain why the call was delivered correctly.

Their answer is stored with the claim.

**If the publisher does not answer before the deadline, the claim is decided with what the user
sent.** It is recorded that they did not answer.

A service that has no publisher account on Kiba cannot answer: it counts as "did not answer".

## 8. The possible decisions

| Decision | When |
|---|---|
| **Full refund** | The service delivered nothing, or delivered something that does not match what it describes. |
| **Partial refund** | The service delivered a useful part. The part that was not delivered is refunded, rounded in the user's favor. For example: 10 results were requested and 6 arrived, so 40% is refunded. |
| **Rejection** | The service delivered what it describes, or the claim has no reason from section 2. |

Each decision carries a short explanation, which the user and the publisher both see.

## 9. Who decides

The Kiba team. The person who decides a claim cannot be the user or the publisher in that case.

In this version there is no appeal and there are no arbitrators from outside the team.

## 10. How the decision is carried out

- **The refund goes back the way you paid:** to your credits if you paid with credits, to your
  deposit if you paid with the deposit.
- **It comes out of the publisher's held earnings.** What is not refunded is released to the
  publisher when their hold ends.
- **Each decision has its transaction on Stellar**, the one that releases or splits the escrow,
  with its link. The exact form of that transaction is being defined and will be added to these
  rules before version 1.0.

## 11. The public record

Each decided claim goes into a public record with:

- the claim number;
- the service;
- the date of the claim and of the decision;
- the reason, by category;
- whether the publisher answered or not;
- the decision and the amount refunded;
- the transaction on Stellar.

**The record does not include the identity of the user or the content of the call.** It does
not include the text the user wrote or the text the publisher wrote either.

## 12. Changes to these rules

The rules carry a version number and a date. A claim is decided with the version that was
published on the day it was filed.

## 13. What applies today and what is being built

| Rule | Status as of 2026-12-23 |
|---|---|
| Claiming a call of your own that was charged and whose earnings are still held | Applies |
| One claim per call; text of 10 to 2,000 characters | Applies |
| An open claim stops the release of those earnings | Applies |
| Decision of rejection, full refund or partial refund, made by the Kiba team | Applies |
| The refund goes back the way it was paid | Applies |
| Reason by category (section 2) | Being built |
| The publisher's answer and its deadline (section 7) | Being built |
| Decision with what the user sent if the publisher does not answer | Being built |
| Public record of decisions with their Stellar transaction (sections 10 and 11) | Being built |
