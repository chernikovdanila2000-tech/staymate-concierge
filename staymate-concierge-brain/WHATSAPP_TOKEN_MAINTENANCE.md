# WhatsApp per-tenant token maintenance

This job uses the existing server config, encrypted channel credentials and
Supabase service connection. No additional credentials or public endpoint.
Both server copies contain the same implementation.

- First check 30s after startup, then every six hours. For every connected
  WhatsApp row with encrypted credentials and an explicit WABA/phone binding,
  it checks the actual token metadata at most daily. A token with 14 days or
  less remaining is eligible for rotation if still valid and provisioned for
  this app with the WhatsApp permissions and confirmed system-user type.
- Meta's documented 60-day **system-user** refresh calls GET
  `/oauth/access_token` with `grant_type=fb_exchange_token`, app ID, app
  secret, the currently valid token and `set_token_expires_in_60_days=true`.
  This is separate from initial Embedded Signup's three-parameter exchange.
- The new token must have an extended expiry, the same app and subject, token
  type, permissions and granular grants, and access to the same phone under
  the same WABA. The old token must also have that WABA/phone binding.
- Store only a successfully validated replacement encrypted with the existing
  AES-256-GCM key; conditional DB update must match the exact previous
  credential object, property, channel type and connected state. No revocation,
  global credential fallback or change to channel connected/status on failure.
  Manual legacy connections without a WABA binding are not rotated blindly.
- Store sanitized status in `credentials.token_maintenance` and log counts
  only. `refresh_failed` is retried the next day; `reauthorization_required`,
  `unsupported_token_type`, `missing_permissions`, `asset_mismatch`,
  `candidate_rejected` and repeated refresh failures require operator review.
  Expiry 0 means non-expiring; missing expiry means unknown, not non-expiring.
  If data access has expired or Meta rejects the existing token, reauthorization
  may be required. No background job can restore revoked/expired consent.
- Meta separately documents business integration system-user (BISU) tokens
  as authorization-code-only, defaulting to no expiry, with a granular-management
  API. The system-user refresh API is **not expressly guaranteed for every
  expiring BISU configuration**. We safely try only when verified eligible,
  never claim refresh success unless the replacement passes all checks.
  Verify against a controlled non-production 60-day BISU before rollout.
- Legacy environment-based WhatsApp send fallback is restricted to a dedicated
  configured `META_WHATSAPP_PROPERTY_ID` and phone. A DB row (including
  disconnected) or ambiguous/failed lookup never falls back to global secrets.
  Existing environment-only deployments must set the explicit WhatsApp
  property ID instead of relying on Messenger/default-property selection.

## Private read-only diagnostic

In the deployed server's private operator shell, from the actual backend
directory, select the exact property ID, then run:

    node diagnose-whatsapp-token.js <property_id>

The script uses the existing SUPABASE_URL, SUPABASE_KEY, META_APP_ID,
META_MESSENGER_APP_SECRET, META_GRAPH_VERSION and channel encryption key;
do not paste their values. It issues read-only GET requests for token debug,
WABA/phone health, funding ID presence (boolean only), business verification
and WABA/phone membership. It prints sanitized metadata, not credentials,
raw Graph response, account IDs, raw error messages or funding ID. Do not
create a public diagnostic route. If a field is unavailable, its error code
is reported separately, not assumed to be a billing or permission problem.
Funding ID presence is not proof a payment method is usable; a send error
such as #10 Paid Message Account requires checking the actual client's
billing/permissions/health independent of token renewal.

## References

- https://developers.facebook.com/docs/business-management-apis/system-users/install-apps-and-generate-tokens/
- https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business#business-integration-system-user-access-tokens
- https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens
- https://developers.facebook.com/docs/graph-api/reference/debug_token
- https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account

## Tests

Run from repository root:
    node --test staymate-concierge-brain/test/whatsapp-token-maintenance.test.js StayMate-Project-3/server/test/whatsapp-token-maintenance.test.js

All tests use synthetic credentials and mock network requests. They prove
request contract, safety gates, encryption, CAS scoping, sanitized output,
fallback isolation and cycle behavior, not Meta's real production acceptance.

## Exceptional designated test-hotel recovery (operator only)

The separate `recover-test-whatsapp-token.js` script is intentionally
restricted to the existing designated test tenant. It is not invoked at
startup, not exposed as an API, and not part of regular renewal or onboarding.
It uses the existing environment system token only when an operator has
confirmed this exact test tenant and its assets. From the private service shell:

    node recover-test-whatsapp-token.js <expected_waba_id> <expected_phone_id> <paid_account_id>

This default dry-run verifies the exact property row is connected, its stored
WABA/phone IDs match, the current encrypted token is valid and bound to the phone,
and the candidate is a same-app non-expiring SYSTEM_USER token with both
WhatsApp permissions and read access to the WABA, its exact phone, and the
separate paid account. If all checks are confirmed, the operator may repeat
the identical command adding `--apply`. Only the exact designated row is
modified with CAS and encrypted storage; no global fallback or startup
mutation, no credential printed, no message sent. The operator should perform
a separate approved send test afterward. Do not use this workaround for any
customer: real tenants must authorize the correct specific business assets.
