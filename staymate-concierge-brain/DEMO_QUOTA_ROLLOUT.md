# Demo quota and Haiku-first routing (review draft)

Base: b5e30cb73d4d629682965b51fc910b29507abb9c.
Active Railway backend root: staymate-concierge-brain. The site lives in StayMate-Project-3/site. Do not deploy the legacy server as a second production backend.

## Behavior
- Only /api/onboarding-chat and /api/onboarding-voice have the public demo quota:
  5 lifetime chat messages per visitor, max 3 lifetime independent voice transcriptions, 60
  per source network/day, 6 per network/minute. No global shared dollar cap.
  Voice dictation does not consume a chat message until it is sent. Both
  chat replies and dictations count toward the combined network cap. The
  server denies further voice once the five chat messages are exhausted. Local storage ID is independent of per-tab session ID. Old
  browser builds without the ID use one independent fallback bucket per network.
  Shared NAT and VPN users share the source-network abuse ceiling; rotating
  networks can still evade anonymous quotas. No quota is absolute without
  authenticated identity. For sustained abuse consider risk-based CAPTCHA
  upstream (not implemented).
- No raw IP/visitor/session IDs are stored in quota rows or logged. The
  HMAC key uses an existing stable server secret (SUPABASE_KEY by default)
  or STAYAI_DEMO_QUOTA_HMAC_KEY if explicitly provisioned. Never publish the
  key; rotating it resets current demo identities. Existing service credential
  must be service_role. Database failures reject demo requests before paid
  provider calls; authenticated customers' widget flow is untouched.
- Text inputs max 2000 chars, JSON body max 16 KiB. Voice multipart is capped
  at canonical mono 16kHz PCM WAV 30 seconds (960,044 bytes) plus 16 KiB
  envelope. The browser auto-stops after 30 seconds and converts with the
  browser decoder/resampler. The server validates byte-exact WAV structure
  and duration before STT; old cached clients must refresh for dictation. Text output max 512 tokens,
  max 2 provider rounds per turn; recent 4 complete turns are retained
  and further trimmed as needed to ensure the serialized model request is
  no more than 24 KiB. No paid count/classifier call. Token count is provider
  dependent, so 24 KiB is a hard request-size limit rather than exact tokens. The only tool updates temporary demo profile in memory.
- The public consultant always uses Haiku 5.5; no fallback to Sonnet.
  Tenant routing governs only paid concierge turns via existing flag
  STAYAI_MODEL_ROUTING=true: Haiku begins every turn, reads context and answers when it can do so
  reliably. In the normal reply call it can request private Sonnet reasoning
  via a dedicated tool only for complex judgment; the server also independently
  guards every non-read-only tool (including future tools) before execution.
  No separate classifier call and no keyword/greeting classification. Validate real-world response correctness on consented
  anonymized examples before deployment. The test /chat requires tenant owner.
  The real widget and existing Meta review paths remain unchanged.

## Deployment prerequisites / order
1. Review this branch against current main and coordinate active work on
   server.js/claude-client.js. No board or production modification is included.
2. In staging only, verify the direct Railway HTTPS service's X-Real-IP is the
   actual peer IP and incoming client-supplied X-Real-IP is replaced (test
   two networks plus a deliberately different header on a harmless endpoint).
   The official Railway docs identify X-Real-IP as the remote client IP:
   https://docs.railway.com/networking/public-networking/specs-and-limits
   and describe the edge's header insertion:
   https://docs.railway.com/networking/edge-networking
   Railway official support confirms overwrite at the public HTTPS edge:
   https://station.railway.com/questions/how-should-an-http-service-verify-railwa-6ba6f7aa
   This does not apply to TCP proxies or service-to-service private ingress.
   The verified project has one service and zero public TCP proxies; validate
   these conditions again before deploy. If verification does not pass, do
   not deploy network throttles with misleading identity. Do not
   blindly trust X-Forwarded-For. Production proxy addresses could otherwise
   combine many visitors in one common network bucket.
3. Apply ONLY staymate-concierge-brain/demo-quota-migration.sql once to the
   correct Supabase project in a transaction, as the database owner. It creates
   a new namespaced table and one security-definer RPC, revokes table access,
   grants execute only to service_role, and does not mutate tenant tables.
   Apply demo-quota-lifetime-migration.sql after the original migration. It preserves retained usage and adds lifetime counters.
   Check execute grants and test staging with mocked provider. Do not apply the
   duplicate legacy migration separately. The RPC fails closed if missing.
4. Configure the validated ingress with STAYAI_DEMO_TRUST_RAILWAY_IP=true
   (requires Railway's built-in RAILWAY_SERVICE_ID). Deploy the new backend
   and site together. Backend accepts old client bodies, but they have
   network fallback and won't show remaining count until site updated.
   Public demo must not be advertised as working until end-to-end smoke test.
5. Confirm demo and genuine tenant/reviewer paths, monitor aggregate model
   usage with channel/reason and token counts. No provider cost is incurred
   by the mocked tests in this branch.

## Rollback
Roll back site and backend as a coordinated pair to the previous verified
release. Previous backend will ignore the new table/RPC; leave them in place
to preserve the daily limits on redeploy and avoid destructive operations.
If only tenant routing quality is the issue, STAYAI_MODEL_ROUTING=false
restores original tenant Sonnet behavior without undoing demo protection.
Do not roll back only the backend to an unmetered demo without a temporary
protective edge rule or explicitly accepting the risk.
SQL is additive; no production cleanup/drop is required, and any future
irreversible removal is separately authorized only once old deployments no
longer invoke the RPC. Lifetime HMAC counters are intentionally retained; only network counters expire. No raw identifiers are stored.

## Verification
Node suites use synthetic test-only values and mocked services. For PostgreSQL
migration, install @electric-sql/pglite outside project and set PGLITE_PATH to
that installation before running node test/demo-quota-sql.local.cjs.
UI spec uses mocked public API and browser microphone.
