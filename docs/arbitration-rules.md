# Kiba claim arbitration rules

**Draft v0.2 · 2026-12-30** · [Versión en español](reglas-de-arbitraje.md)

> This document is a draft and may change before version 1.0. Section 13 says which parts Kiba
> already applies today and which are still being built.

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
2. It went to a service published in the Kiba catalog that charges through Kiba. External
   services and licensed purchases are left out (section 3).
3. It was charged and not refunded.
4. The earnings from that call are still held (see the deadlines in section 4).

And for one of these reasons:

| Reason | Example |
|---|---|
| It delivered nothing | The response came back empty or with only an error message, and the call was charged. |
| It delivered something different from what it describes | The service says it translates into English and returned the same text untranslated. |
| It delivered an incomplete or broken response | A file that does not open, a result cut off halfway. |
| The response tries to give orders to your assistant | The text of the response tells the assistant to buy another service or to change your settings. |

## 3. What cannot be claimed

- A call that failed and that Kiba already refunded on its own. If the service does not answer,
  Kiba refunds the money on the spot; there is no need to file a claim.
- A free call.
- A call that already had a claim. There is one claim per call; a second one is rejected.
- A call whose deadline has passed. That claim is rejected.
- The price. These rules are not for arguing about how much a service costs.
- A payment to an external API. There are two cases: an API you called with its web address,
  and an external service, which is an API that charges on its own and that someone listed in
  the catalog. In both, the payment reaches the API on the spot and Kiba holds nothing: there
  is nothing to refund from.
- A licensed purchase, that is, content delivered with a license document. The payment reaches
  the publisher on the spot, because that transaction is the proof of the license, and nothing
  is held. In this version it cannot be claimed; this will be reviewed before version 1.0.
- A billing error by Kiba, such as the same call charged twice. It is not the publisher's fault
  and it is not settled with these rules: report it to the Kiba team through the contact shown
  on kiba.tools.
- A correct result that was not useful to you. The service has to deliver what it describes; it
  does not answer for what you expected to do with it.

## 4. Deadlines

**To file a claim.** From the moment of the call until the earnings from that call are
released. How long the release takes depends on the publisher:

| Publisher | Days held |
|---|---|
| New | 14 |
| Verified | 3 |
| Trusted | 1 |

The days count from the moment the earnings enter the hold, not from the call, so the real
deadline is somewhat longer than the number in the table. The dashboard shows, on each call,
the date until which you can claim it once it is known.

**For the publisher to answer.** 48 hours from the moment the claim appears in their dashboard.

**For Kiba to decide.** 72 hours from the publisher's answer, or from the end of their deadline.
If the publisher is not asked (section 7), 72 hours from the moment the claim is filed.

While a claim is open, the hold that contains those earnings is not released, even if its days
are over. A hold gathers the earnings of one service in one period, so the other earnings of
that period wait too. If Kiba goes past its deadline, the claim stays open and the earnings
stay held: nobody wins or loses because of the delay.

## 5. How to file a claim

The person who owns the account files it, from the dashboard, on the call they want to claim.
An assistant or an API key cannot file claims: filing a claim is the person's decision.

You have to choose a reason from section 2 and say what happened, in at least 10 characters and
at most 2,000. It has to be readable: it carries at least one letter or number, and characters
that cannot be seen are removed before it is stored. What counts toward the minimum is what can
be read: several spaces or line breaks in a row count as one, and what shows as an empty box
does not count. The same goes for what the publisher and the person who decides write.

An account can have up to 20 open claims at a time. When one of them is decided, it can file
another. Claims on which Kiba is already past its deadline do not count toward that limit:
Kiba's delay does not take away anyone's time to claim another call.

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

What Kiba stored about the call weighs more than what either side says. If the evidence is
still not enough to know what happened:

- If the publisher answered, the claim is rejected: whoever claims has to show the failure.
- If the publisher did not answer, what the user said stands, unless what Kiba stored about the
  call contradicts it.
- If the publisher was not asked (section 7), nobody failed to answer: the claim is rejected,
  the same as when the publisher answered.

## 7. The publisher's answer

When a claim comes in, the publisher sees it in their dashboard with the reason and the call.
They have 48 hours to do one of three things:

1. **Accept** the full refund.
2. **Propose** a partial refund and explain why.
3. **Not accept** and explain why the call was delivered correctly.

Their answer is stored with the claim. If they accept the full refund, Kiba decides it that way
with no further steps.

**If the publisher does not answer before the deadline, the claim is decided with what the user
sent.** It is recorded that they did not answer.

The account that published the service when the call was made answers. Kiba records it with
each paid call: it is the account that, at that moment, had linked the wallet that owned the
service in the registry or, if none had, the last one that did. An account that links another
wallet keeps answering for what it registered with the previous one. What happens afterwards
does not change who is asked: removing the service, registering it again from another account,
or changing wallets. Whoever registers that same name later does not answer for the earlier
calls and does not see them.

If at that moment the wallet that owned the service did not belong and had never belonged to
any Kiba account, the account that has it linked when the claim is filed answers, and if there
is none, the account of the wallet that was paid for that call: the refund would come out of its
earnings. In both cases, if no account has it linked, the last one that had it counts. Linking a
wallet requires signing with it. If there is none either, there is nobody to ask: the claim goes
straight to Kiba's decision, and both the claim and the record say the publisher was not asked.

For calls made before this version of the rules Kiba does not have that data recorded: the
account of the wallet that was paid for the call answers (the one that has it linked or, if
none, the last one that had it).

If you claim a call to a service you publish yourself, there is no publisher stage either: the
claim goes straight to Kiba, and an account that is not yours decides it.

## 8. The possible decisions

| Decision | When |
|---|---|
| **Full refund** | The service delivered nothing, or delivered something that does not match what it describes. Everything you paid for that call is refunded. |
| **Partial refund** | The service delivered a useful part. The part that was not delivered is refunded, rounded in the user's favor. For example: 10 results were requested and 6 arrived, so 40% is refunded. If the part cannot be measured, Kiba sets the percentage and explains it in the decision. |
| **Rejection** | The service delivered what it describes, or the claim has no reason from section 2. |

Each decision carries a short explanation, which the user and the publisher both see.

Kiba may reject, with no further steps, repeated and unfounded claims from the same account.
"Repeated" means that account has at least two other claims, on any service and whether open
or already decided. That rejection does not wait for the publisher's answer: both the claim and
the record say the publisher was not asked, and the public record says it was made with no
further steps.

## 9. Who decides

The Kiba team. The account that decides a claim cannot be the account that claims, or the
account of the publisher of that service (the one that answers the claim, the one that has it
in its list today and the one that has or had linked the wallet that owned the service when the
call was made), or the account that was paid for that call (the one that has or had linked the
wallet that was paid).

In this version the decision is final: there is no appeal and there are no arbitrators from
outside the team.

## 10. How the decision is carried out

- **The refund reaches you when the claim is decided, the way you paid:** to your credits if
  you paid with credits, to your deposit if you paid with the deposit.
- **It comes out of the publisher's earnings.** Kiba advances it to you and recovers it from
  those earnings before they reach the publisher. What is not refunded is released to the
  publisher when their hold ends.
- **Each decision, refund or rejection, is recorded on Stellar with a transaction of its own.**
  That transaction carries the fingerprint (hash) of the decision data shown in the public
  record, so anyone can check that the record did not change afterwards.
- **The escrow has its link too.** When the hold of those earnings is released or split, the
  link of that transaction is added to the record.

## 11. The public record

Each decided claim goes into a public record, which can be read without signing in, with:

- the claim number;
- the service;
- the day it was filed and the day it was decided;
- the reason, by category;
- what the publisher did: accepted, proposed a part, did not accept, did not answer or was not asked
  (section 7, and the rejection with no further steps of section 8);
- the decision, the amount claimed and the amount refunded;
- whether it was a rejection with no further steps;
- the version of the rules it was decided with;
- the links of its transactions on Stellar.

**The record does not include the identity of the user or the content of the call.** It does
not carry the name, the email or the wallet of whoever claimed, or the identifier of the call,
or what the user, the publisher or Kiba wrote.

Apart from this record, when a claim ends in a refund Kiba adds it to its usage contract on
Stellar, which keeps the totals of each service. Today that entry includes the claim number
and, if the account has a wallet, its address. It does not include a name or an email.

## 12. Changes to these rules

The rules carry a version number and a date. A claim is decided with the version that was
published on the day it was filed.

| Version | Date | What changed |
|---|---|---|
| 0.1 | 2026-12-24 | First draft. |
| 0.2 | 2026-12-30 | Up to 20 open claims per account. The text has to be readable. The account that published the service when the call was made answers, recorded with the payment; what happens when it had no account or the service is claimed by its own publisher, and how the claim is decided then. Rejection with no further steps requires two other claims from the same account. The account that was paid for the call is a party. The record says "not asked" and links the escrow contract. |

## 13. What applies today and what is being built

| Rule | Status as of 2027-01-04 |
|---|---|
| Claiming a call of your own that was charged and whose earnings are still held | Applies |
| One claim per call; text of 10 to 2,000 characters | Applies |
| An open claim stops the release of that hold | Applies |
| Decision of rejection, full refund or partial refund, made by the Kiba team | Applies |
| The refund arrives when the claim is decided and goes back the way it was paid | Applies |
| Payments to external APIs cannot be claimed | Applies |
| Licensed purchases cannot be claimed | Applies |
| Only the person, from the dashboard, files the claim (section 5) | Applies |
| Reason by category (section 2) | Applies |
| The publisher's answer, its deadline and Kiba's deadline (sections 4 and 7) | Applies |
| If the publisher does not answer, that is recorded and the claim goes to Kiba's decision with what the user sent | Applies |
| Explanation in each decision (section 8) | Applies. It is required |
| The account that decides cannot be a party to the case (section 9) | Applies |
| Up to 20 open claims per account, not counting those on which Kiba is past its deadline (section 5) | Applies |
| The account that published the service when the call was made answers, recorded with the payment; an account that changes wallets keeps answering for what it registered with the previous one; if it had no account, the one that has the owner wallet or the one that was paid; a claim on your own service goes straight to Kiba (section 7) | Applies |
| Rejection with no further steps only for an account with at least two other claims, and stated in the record (section 8) | Applies |
| Stellar transaction for each decision, with the hash of its public data (section 10) | Applies |
| Public record without signing in (section 11) | Applies |
| The escrow's link in the record (section 10) | Applies in part. The record links the escrow contract and says whether the hold is still held, was released or was split, and on which day. The direct link to the transaction of that release or split is being built |

Claims filed before 2027-01-04 are decided with the rules of that moment: they have no reason by
category and no publisher stage. The ones that were already decided appear in the record without
a transaction of their own, and the record says so.
