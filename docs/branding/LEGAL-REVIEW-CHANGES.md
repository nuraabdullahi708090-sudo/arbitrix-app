# Substantive legal changes - for review

Everything below was changed on 2026-11-29 in `public/terms-of-service.html` and
`public/privacy-policy.html`. The intent was accuracy, not new obligations: each item
is either (a) a factual correction because the text did not match the product, or
(b) new factual disclosure of a feature that already exists. Items marked **NEW
CLAUSE** add text that a lawyer should read before publication.

## Terms of Service

| # | Section | Change | Type |
| --- | --- | --- | --- |
| 1 | Intro | Named the operator: "Kalderix is operated by Arbitrix Trading." | factual completeness |
| 2 | Intro | "cryptocurrency arbitrage trading platform" -> "automated multi-asset arbitrage trading platform" | correction |
| 3 | Risk box | "Cryptocurrency trading involves substantial risk of loss" -> "Trading across financial and commodity markets..." and added "arbitrage opportunities are not risk-free" | correction + disclosure |
| 4 | 2. Description | "AI-powered cryptocurrency arbitrage trading automation" -> "Automated arbitrage execution across the instruments the platform supports". No AI claim remains anywhere in the documents. | correction |
| 5 | 2.1 **NEW CLAUSE** | Supported instruments: precious metals, foreign exchange, stocks and indices, cryptocurrencies, energy and other commodities (including agricultural). Deliberately says availability is "displayed in the platform" and makes no venue-connectivity claim. | new disclosure |
| 6 | 4.1 Deposits | "deposit cryptocurrency to your designated wallet address" -> "send the deposit asset and network displayed in the platform to the wallet address generated for your deposit" | correction (USDT/TRC20 is the only accepted rail) |
| 7 | 4.2 Withdrawals | "prior deposit" -> "prior qualifying deposit"; **added** "A minimum withdrawal amount applies and is displayed on the withdrawal screen" | correction + new disclosure |
| 8 | 4.2 Withdrawals | "Withdrawal fees may apply (network fees)" -> "Network fees charged by the blockchain may apply" | correction |
| 9 | 4.3 **NEW CLAUSE** | Promotional credit: virtual trading capital, not a deposit, not withdrawable or exchangeable for cash, tradable in LIVE mode, withdrawal needs a qualifying deposit + one completed trade, realised profit subject to the limit displayed in the platform | new disclosure of an existing feature |
| 10 | 5.2 | "Cryptocurrency markets are highly volatile" -> "Markets across all supported asset classes can be highly volatile" | correction |
| 11 | 5.3 **NEW CLAUSE** | Third-party services: deposits are processed by third-party payment providers; hosting, database, e-mail and messaging providers are independent | new disclosure |
| 12 | 6. Fees | Removed "Trading Fees: Variable fees per transaction" (no per-trade fee exists in the ledger) -> "does not currently charge a separate fee per trade; any fee introduced will be disclosed in the platform". Removed the separate "Withdrawal Fees" bullet; network costs attributed to the network. | correction - **confirm with finance** |
| 13 | 16. Contact | Unchanged apart from the domain question (see `DOMAIN-CUTOVER.md`). | none |

## Privacy Policy

| # | Section | Change | Type |
| --- | --- | --- | --- |
| 14 | Intro | Same multi-asset correction; operator already named | correction |
| 15 | 1.1 | Removed "phone number" (never collected) and added "account preferences (for example your interface language)" | correction |
| 16 | 1.1 | KYC description replaced "government-issued ID and proof of address" with the actual form fields: legal name, date of birth, country, residential address, ID document, selfie holding it | correction - **confirm the form is the only KYC source** |
| 17 | 1.1 **NEW** | "Referral Information" (code, whether an account used it, earnings) | new disclosure |
| 18 | 1.1 | Communication data now names the in-app support chat and the Telegram support bot | correction |
| 19 | 1.3 | Financial list expanded to deposit addresses, withdrawal addresses, transaction ids, deposit/withdrawal records, balances (incl. promotional credit and referral earnings), executed trades, referral/subscription records | correction |
| 20 | 2 | Use list expanded: ledger recording, promotional credit / referral / subscription administration, support replies, identity-verification record-keeping, abuse prevention | correction |
| 21 | 3 | Sharing list now names the categories actually in use: payment provider, hosting/database/storage, e-mail, Meta pixel (consent-gated), Telegram, legal, business transfer, consent | correction - **no provider is named by brand** |
| 22 | 4 | Removed "End-to-end encryption" (false: TLS in transit) and "Regular security audits and penetration testing" (not evidenced). Replaced with HTTPS/TLS, salted password hashes, access controls, optional 2FA | correction - **if a security programme exists, add it back with evidence** |
| 23 | 5 | Removed "Deliver personalized content and advertisements" (the platform serves no in-app ads). Added the consent-gated Meta pixel and browser-storage sign-in | correction |
| 24 | 6 | Added: some records (transaction, verification) may be retained and not deleted immediately | new qualification |
| 25 | 7 | Added: transaction and verification records are kept for record-keeping, accounting and fraud-prevention obligations | new disclosure |
| 26 | 9 | "We ensure appropriate safeguards are in place" -> "we rely on the safeguards those providers make available" | correction (no SCC/TIA documentation is on file) |
| 27 | 11 | Contact block unchanged apart from the domain | none |

## Still open - needs a decision, not a copy edit

1. **Governing law / jurisdiction.** The Terms say "applicable laws" and "binding
   arbitration or competent courts" without naming a jurisdiction. This was left
   untouched: inventing one (e.g. the Netherlands because of the KVK registration)
   would be a contractual change. A lawyer must choose the law and forum.
2. **Processing time.** The Terms state 24-72 hours; the app tells customers
   withdrawals "usually take 15-30 minutes". Withdrawals are created as `pending`
   and paid manually, so the in-app figure is the optimistic one. One of the two
   must change (product decision, then copy).
3. **Withdrawal minimum disclosure.** The platform enforces a minimum but discloses
   it only on the withdrawal screen (an approved disclosure policy), while the
   landing page and the support bot say there is no minimum. The Terms now say "a
   minimum withdrawal amount applies and is displayed" - legally safe, but the
   public copy and the enforced rule still disagree.
4. **Limitation of liability** ("shall not exceed amounts you've deposited") and the
   30-day pre-action waiting period were left exactly as they were; both are
   commonplace but jurisdiction-sensitive.
5. **KYC/AML wording.** "KYC/AML compliance" was replaced by "identity-verification
   and record-keeping obligations that apply to us", because no AML programme is
   documented in the repo. If the operator has AML obligations, the stronger
   wording should be restored.
6. **Data controller identity and privacy contact.** Only the in-app chat and the
   website are given. A postal/company address and a dedicated privacy mailbox are
   normally required (GDPR Art. 13); the repo has no verified address for that
   purpose.
7. **Retention periods** are described qualitatively. Specific periods need a
   documented retention policy.
8. **Self-service deletion.** The policy offers a right to delete, but the app has
   no deletion endpoint; requests are handled manually through support.
9. **Subscriptions.** The Terms mention subscription/one-time activation "where
   offered". The landing page advertises "14-day Live experience before the
   subscription is due"; the billing RPC charges the first month immediately on
   activation. One of the two is wrong - it was NOT changed here because it is a
   commercial term.
10. **Translated legal documents.** None exist: both documents are English-only
    single-page HTML. The six in-app locales carry product copy, not legal text.
    If translated versions are published, each needs professional legal review.
