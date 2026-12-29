# Conservative tenant knowledge retrieval

Base PR #3: 33b6098c9e000eda8eecfdba9a22934746b5a14c.
This follows the Haiku-first routing release. It affects only paid/test
tenant concierge turns and never the public product demo, quota, STT,
webhook authentication, billing, or schema.

## What changes
- Both hotel_info and business_facts are already retrieved by exact property_id.
  This adds local query-aware retrieval over that current tenant's fields.
- Small knowledge bases (<=24 KiB, or fewer than 8 nonempty fields) always
  preserve all existing facts. The current live data are smaller than 1 KiB.
- For large catalogs, a conservative high-confidence multi-term match against
  field names and full field contents, with recent conversation context,
  multilingual aliases and simple inflection tolerance, selects all plausible
  whole records. Policies, fees, payment/refund/conditions/safety/restrictions,
  addresses/hours and important exceptions detected in field names or values
  are retained. A partial subset is used only if it is <=16 KiB, <=20 fields,
  has high query coverage and gives a meaningful size reduction.
- Broad, follow-up, weak, conflicting, cross-language or unfamiliar matches
  retain full context; no guessing from absence in a partial view. This is a
  lexical retrieval baseline, not a multilingual embedding model; it cannot
  guarantee semantic recall for arbitrary facts. The full fallback is
  designed to prevent silent losses in ambiguous cases.
- Haiku can request full facts using a private internal tool. Any model-proposed
  Sonnet handoff, human escalation or booking while partial automatically
  expands to full facts first. One expansion per turn maximum, then normal
  routing. No internal tool result, raw facts or query is logged/persisted.
- Actual availability and price of hotel rooms still always use fresh
  check_availability. Booking/escalation protections are unchanged.
- No new inference provider, embeddings, API keys, database, or per-request
  classifier. Expansion can add one extra Haiku completion in unclear cases;
  compare total input usage, not just first request, before claiming savings.

## Verification
Mocked synthetic tests cover whole-field retrieval, related records,
policy exceptions, unknown/short/broad questions, multilingual matches,
tenant isolation, full expansion and no duplicate real actions, and kill switch.

## Safe release
Keep separate commit/PR from #3; base it on the verified merged #3 commit
before integration. If #3 advances, diff/rebase before proposing release.
No database migration required. Enabled only when STAYAI_MODEL_ROUTING=true;
set STAYAI_KNOWLEDGE_RETRIEVAL=false to restore the full original knowledge
context without reverting Haiku-first. Do not invent a token savings claim
until measured under representative usage. Aggregate logs source_bytes and
selected_bytes only; AI usage adds full/partial label.
