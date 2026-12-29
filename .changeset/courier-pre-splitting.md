---
"@dinkuskit/courier": patch
---

Pre-split outgoing delivery envelopes safely within downstream 30-call sandbox budgets, preserve deterministic child delivery IDs and per-order causal ordering across split chunks, and recover oversized pending batches or rejections without advancing past the durably completed prefix.
