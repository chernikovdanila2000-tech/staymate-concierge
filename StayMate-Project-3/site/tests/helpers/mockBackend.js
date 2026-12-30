// Shared test double for Supabase (both the classic-script UMD build used by
// the marketing pages, and the ESM import used by cabinet/index.html) plus
// the Railway backend API. Real network access to these hosts is blocked in
// the CI/sandbox environment, so every E2E test runs against this instead.
//
// State lives in a small in-page object (window.__qaState) so a test can
// flip it (sign in, add a property, etc.) and the mock reacts accordingly.

const DEFAULT_STATE = {
  session: null, // { user: { id, email, created_at } }
  property: null, // { property_id, hotel_name, ... } | null
  rooms: [], // rows from the `rooms` table for the current property
  channels: [], // rows from the `channels` table for the current property
  hotelInfo: null, // row from the `hotel_info` table for the current property
  escalations: [], // rows from the `escalations` table for the current property
  conversations: [], // rows from the `conversations` table: { property_id, channel, chat_id, messages }
  bookings: [], // rows from the `bookings` table for the current property
  reminders: [], // rows from the `reminders` table
  users: {}, // email -> { password, user }
  signInError: null,
  failNextRequest: null, // url substring to fail once
  requireEmailConfirmation: false, // mirrors Supabase's "Confirm email" toggle
  signInDelayMs: 0, // artificial latency, for testing in-flight/double-submit UI states
  queryDelayMs: 0, // artificial latency on rooms/channels/hotel_info selects, for testing parallel vs sequential loading
  failContactForm: false, // make /api/contact respond with an error, to test the contacts.html form's failure path
  failEscalationReply: false, // make /api/escalations/reply respond with an error, to test the cabinet's failure path
  failEscalationDelete: false, // simulate RLS silently blocking escalations/conversations .delete() (no error, 0 rows), e.g. before the delete migration is run
  failPropertiesQuery: false, // make the properties select() return an error, to test the cabinet's "stuck on the login screen while actually signed in" failure path
  onboardingProfile: null, // { business_name, business_type, proposedPriceUah, priceJustification, ... } | null — served from GET /api/onboarding-profile/:sessionId
  businessSetup: { businessType: 'СТО', fields: { 'Про бізнес': '', 'Адреса': '', 'Графік роботи': '', 'Кількість постів': '' } }, // what POST /api/business-setup/suggest returns; null = the endpoint fails (tests the client-side fallback)
  businessFacts: null, // the business_facts row ({ property_id, fields }) for a non-hotel account
};

function buildClientSource() {
  return `
  // Persisted through localStorage (like the real Supabase client persists
  // its session token) so that signOut() + location.reload() — which the
  // app actually does — reflects the logged-out state after reload instead
  // of resetting back to whatever state the test started with.
  function __qaGetState(){
    if (window.__qaState) return window.__qaState;
    try {
      const saved = localStorage.getItem('__qaState');
      window.__qaState = saved ? JSON.parse(saved) : ${JSON.stringify(DEFAULT_STATE)};
    } catch (e) {
      window.__qaState = ${JSON.stringify(DEFAULT_STATE)};
    }
    return window.__qaState;
  }
  // Call after any mutation (session/property/users) — including nested
  // property writes like st.users[email] = ... — so it survives the
  // app's own signOut()+location.reload() the same way a real persisted
  // Supabase session would.
  function __qaPersist(){ try { localStorage.setItem('__qaState', JSON.stringify(window.__qaState)); } catch (e) {} }

  function __qaMakeUser(email){
    return { id: 'u_' + email.replace(/[^a-z0-9]/gi,'_'), email, created_at: new Date().toISOString() };
  }

  function __qaClient(){
    return {
      auth: {
        getSession: async () => ({ data: { session: __qaGetState().session } }),
        getUser: async () => ({ data: { user: __qaGetState().session ? __qaGetState().session.user : null } }),
        onAuthStateChange: (cb) => { window.__qaAuthCb = cb; return { data: { subscription: { unsubscribe(){} } } }; },
        signInWithPassword: async ({ email, password }) => {
          const st = __qaGetState();
          if (st.signInDelayMs) await new Promise((r) => setTimeout(r, st.signInDelayMs));
          window.__qaSignInCalls = (window.__qaSignInCalls || 0) + 1;
          if (st.signInError) return { data: {}, error: { message: st.signInError } };
          const rec = st.users[email];
          if (!rec || rec.password !== password) {
            return { data: {}, error: { message: 'Invalid login credentials' } };
          }
          st.session = { user: rec.user };
          __qaPersist();
          return { data: { session: st.session, user: rec.user }, error: null };
        },
        signUp: async ({ email, password, options }) => {
          window.__qaSignUpCalls = window.__qaSignUpCalls || [];
          window.__qaSignUpCalls.push({ email, emailRedirectTo: options && options.emailRedirectTo });
          const st = __qaGetState();
          if (st.users[email]) {
            const user = st.users[email].user;
            return { data: { user: { ...user, identities: [] } }, error: null };
          }
          const user = __qaMakeUser(email);
          st.users[email] = { password, user };
          if (st.requireEmailConfirmation) {
            __qaPersist();
            return { data: { session: null, user: { ...user, identities: [{ id: '1' }] } }, error: null };
          }
          st.session = { user };
          __qaPersist();
          return { data: { session: st.session, user: { ...user, identities: [{ id: '1' }] } }, error: null };
        },
        signOut: async () => { __qaGetState().session = null; __qaPersist(); return {}; },
        resetPasswordForEmail: async (email, opts) => {
          window.__qaResetPasswordCalls = window.__qaResetPasswordCalls || [];
          window.__qaResetPasswordCalls.push({ email, redirectTo: opts && opts.redirectTo });
          return { error: null };
        },
        updateUser: async ({ password }) => {
          if (password && password.length < 6) return { error: { message: 'Password should be at least 6 characters' } };
          return { error: null };
        },
      },
      from: (table) => {
        // Thin thenable query-builder stand-in: .eq() ACCUMULATES filters
        // (needed so e.g. rooms.update({...}).eq('id', X).eq('property_id', Y)
        // only touches the one matching row, like real PostgREST/RLS would),
        // every other chain method returns itself, and the chain resolves
        // via .then()/.maybeSingle()/.single() to whatever resolveFn()
        // returns — matching how real supabase-js query builders are
        // themselves thenable (the app frequently awaits a chain directly
        // without a trailing .select()).
        function makeQuery(resolveFn) {
          const filters = {};
          const q = {
            eq: (col, val) => { filters[col] = val; return q; },
            order: () => q,
            select: () => q,
            limit: () => q,
            single: async () => resolveFn(filters),
            maybeSingle: async () => resolveFn(filters),
            then: (resolve, reject) => Promise.resolve(resolveFn(filters)).then(resolve, reject),
          };
          return q;
        }
        function rowMatches(row, filters) {
          return Object.entries(filters).every(([k, v]) => String(row[k]) === String(v));
        }

        return {
          select: () => makeQuery(async (filters) => {
            const st = __qaGetState();
            // Artificial per-query latency (opt-in via st.queryDelayMs) so tests
            // can tell a parallel Promise.all from a sequential await chain: with
            // 3 independent delayed queries, parallel finishes in ~1 delay,
            // sequential takes ~3.
            if (st.queryDelayMs && ['rooms', 'channels', 'hotel_info'].includes(table)) {
              window.__qaQueryStarts = window.__qaQueryStarts || {};
              window.__qaQueryStarts[table] = Date.now();
              await new Promise((r) => setTimeout(r, st.queryDelayMs));
            }
            if (table === 'properties') {
              if (st.failPropertiesQuery) return { data: null, error: { message: 'mock network failure' } };
              return { data: st.property, error: null };
            }
            if (table === 'rooms') return { data: (st.rooms || []).filter((r) => rowMatches(r, filters)), error: null };
            if (table === 'channels') return { data: (st.channels || []).filter((r) => rowMatches(r, filters)), error: null };
            if (table === 'hotel_info') return { data: st.hotelInfo || null, error: null };
            if (table === 'business_facts') return { data: st.businessFacts || null, error: null };
            if (table === 'escalations') return { data: (st.escalations || []).filter((r) => rowMatches(r, filters)), error: null };
            if (table === 'bookings') return { data: (st.bookings || []).filter((r) => rowMatches(r, filters)), error: null };
            if (table === 'conversations') {
              const match = (st.conversations || []).find((r) => rowMatches(r, filters));
              return { data: match || null, error: null };
            }
            return { data: null, error: null };
          }),
          insert: (row) => {
            const doInsert = () => {
              const st = __qaGetState();
              const arr = Array.isArray(row) ? row : [row];
              if (table === 'rooms') {
                const withIds = arr.map((r) => ({ id: 'r_' + Math.random().toString(36).slice(2, 9), amenities: [], ...r }));
                st.rooms = (st.rooms || []).concat(withIds);
                __qaPersist();
                return { data: withIds, error: null };
              }
              if (table === 'business_facts') {
                st.businessFacts = arr[0];
                __qaPersist();
                return { data: arr, error: null };
              }
              if (table === 'properties') {
                st.property = { ...arr[0], subscription_status: 'inactive', trial_ends_at: new Date(Date.now() + 3 * 86400000).toISOString() };
                __qaPersist();
                return { data: st.property, error: null };
              }
              return { data: arr, error: null };
            };
            return {
              select: () => ({ single: async () => doInsert() }),
              then: (resolve, reject) => Promise.resolve(doInsert()).then(resolve, reject),
            };
          },
          delete: () => makeQuery((filters) => {
            const st = __qaGetState();
            // Simulates RLS silently blocking the delete (real Postgres: 0 rows
            // affected, no error) — e.g. the owner DELETE policy migration
            // hasn't been run in Supabase yet.
            if (st.failEscalationDelete && (table === 'escalations' || table === 'conversations')) {
              return { data: [], error: null };
            }
            // Mirrors real PostgREST: .delete().select() returns the rows that
            // actually matched (and got deleted), so a caller can tell "deleted
            // 0 rows" (e.g. blocked by RLS) apart from "deleted, but nothing
            // matched" the same way the real backend would.
            let deleted = [];
            if (table === 'rooms') { deleted = (st.rooms || []).filter((r) => rowMatches(r, filters)); st.rooms = (st.rooms || []).filter((r) => !rowMatches(r, filters)); }
            if (table === 'channels') { deleted = (st.channels || []).filter((r) => rowMatches(r, filters)); st.channels = (st.channels || []).filter((r) => !rowMatches(r, filters)); }
            if (table === 'escalations') { deleted = (st.escalations || []).filter((r) => rowMatches(r, filters)); st.escalations = (st.escalations || []).filter((r) => !rowMatches(r, filters)); }
            if (table === 'conversations') { deleted = (st.conversations || []).filter((r) => rowMatches(r, filters)); st.conversations = (st.conversations || []).filter((r) => !rowMatches(r, filters)); }
            __qaPersist();
            return { data: deleted, error: null };
          }),
          update: (patch) => makeQuery((filters) => {
            const st = __qaGetState();
            if (table === 'properties' && st.property) { Object.assign(st.property, patch); }
            if (table === 'hotel_info') { st.hotelInfo = { ...(st.hotelInfo || {}), ...patch }; }
            if (table === 'rooms') {
              st.rooms = (st.rooms || []).map((r) => (rowMatches(r, filters) ? { ...r, ...patch } : r));
            }
            if (table === 'escalations') {
              st.escalations = (st.escalations || []).map((r) => (rowMatches(r, filters) ? { ...r, ...patch } : r));
            }
            if (table === 'bookings') {
              st.bookings = (st.bookings || []).map((r) => (rowMatches(r, filters) ? { ...r, ...patch } : r));
            }
            __qaPersist();
            return { error: null };
          }),
          upsert: (row) => makeQuery(() => {
            const st = __qaGetState();
            if (table === 'channels') {
              st.channels = st.channels || [];
              const idx = st.channels.findIndex((c) => c.channel_type === row.channel_type);
              if (idx >= 0) st.channels[idx] = { ...st.channels[idx], ...row };
              else st.channels.push(row);
              __qaPersist();
            }
            if (table === 'hotel_info') { st.hotelInfo = { ...(st.hotelInfo || {}), ...row }; __qaPersist(); }
            return { error: null };
          }),
        };
      },
      // Mirrors the commit_room_bulk_upload Postgres function (see
      // rooms-bulk-upload-migration.sql): rows with an id update the
      // matching room, rows without one insert a new one.
      rpc: async (fnName, params) => {
        const st = __qaGetState();
        if (fnName === 'commit_room_bulk_upload') {
          const incoming = (params && params.p_rooms) || [];
          for (const r of incoming) {
            if (r.id) {
              st.rooms = (st.rooms || []).map((room) => (String(room.id) === String(r.id) ? { ...room, ...r } : room));
            } else {
              st.rooms = (st.rooms || []).concat([{ id: 'r_' + Math.random().toString(36).slice(2, 9), property_id: params.p_property_id, ...r }]);
            }
          }
          __qaPersist();
          return { data: st.rooms, error: null };
        }
        return { data: null, error: null };
      },
    };
  }

  // Intercepts the cabinet's plain window.fetch() calls to the Railway
  // backend's channel-connect endpoints (Block 4) — these aren't Supabase
  // calls, so they can't go through __qaClient() above. Short-circuiting
  // fetch() here (instead of a Playwright page.route) lets the mock persist
  // the resulting channel row into __qaState, so a later loadChannels()
  // (a real Supabase-mock read) sees the effect of the connect/disconnect,
  // the same way the real backend would leave a row a later read picks up.
  if (!window.__qaFetchPatched) {
    window.__qaFetchPatched = true;
    var __qaOrigFetch = window.fetch.bind(window);
    window.fetch = function (url, opts) {
      var urlStr = String(url);
      var method = (opts && opts.method) || 'GET';

      if (urlStr.indexOf('/api/connect-channel') !== -1 && method === 'POST') {
        var st = __qaGetState();
        var body = JSON.parse((opts && opts.body) || '{}');
        var status = 'connected';
        if (body.channelType === 'whatsapp' && (!body.credentials || !body.credentials.phone_number_id || !body.credentials.access_token)) status = 'error';
        if (body.channelType === 'instagram' && (!body.credentials || !body.credentials.instagram_account_id || !body.credentials.access_token)) status = 'error';
        if (body.channelType === 'messenger' && (!body.credentials || !body.credentials.access_token)) status = 'error';
        var respBody = { ok: status !== 'error', status: status };
        if (status !== 'error') {
          st.channels = st.channels || [];
          var idx = st.channels.findIndex(function (c) { return c.channel_type === body.channelType; });
          var row = { property_id: body.propertyId, channel_type: body.channelType, credentials: body.credentials, connected: true, status: 'connected', status_detail: null };
          if (idx >= 0) st.channels[idx] = Object.assign({}, st.channels[idx], row);
          else st.channels.push(row);
          __qaPersist();
        } else {
          respBody.error = 'Заповніть усі поля.';
        }
        return Promise.resolve(new Response(JSON.stringify(respBody), { status: status === 'error' ? 400 : 200, headers: { 'Content-Type': 'application/json' } }));
      }

      if (urlStr.indexOf('/api/disconnect-channel') !== -1 && method === 'POST') {
        var st2 = __qaGetState();
        var body2 = JSON.parse((opts && opts.body) || '{}');
        st2.channels = st2.channels || [];
        var idx2 = st2.channels.findIndex(function (c) { return c.channel_type === body2.channelType; });
        var row2 = { property_id: body2.propertyId, channel_type: body2.channelType, credentials: {}, connected: false, status: 'disconnected', status_detail: null };
        if (idx2 >= 0) st2.channels[idx2] = Object.assign({}, st2.channels[idx2], row2);
        else st2.channels.push(row2);
        __qaPersist();
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }

      return __qaOrigFetch(url, opts);
    };
  }

  window.__qaInstallClient = __qaClient;
  `;
}

/**
 * Installs Supabase + Railway API mocks on a page BEFORE navigation.
 * @param {import('@playwright/test').Page} page
 * @param {object} [initialState] partial overrides for DEFAULT_STATE
 */
async function installBackendMock(page, initialState = {}) {
  const state = { ...DEFAULT_STATE, ...initialState };

  await page.addInitScript(
    ({ src, state }) => {
      eval(src); // defines window.__qaInstallClient / __qaGetState
      // Only seed localStorage on the very first navigation of this test
      // (fresh context => empty localStorage); a later reload within the
      // same test — e.g. after the app's own signOut()+reload() — should
      // see whatever the mock persisted, not jump back to the test's
      // original starting state.
      if (!localStorage.getItem('__qaStateSeeded')) {
        localStorage.setItem('__qaState', JSON.stringify(state));
        localStorage.setItem('__qaStateSeeded', '1');
      }
      // Classic UMD global used by marketing pages via supabase-config.js.
      window.supabase = { createClient: () => window.__qaInstallClient() };
    },
    { src: buildClientSource(), state }
  );

  // cabinet/index.html imports supabase-js as an ES module from jsdelivr.
  await page.route('**/supabase-js@2/+esm', (route) => {
    route.fulfill({
      contentType: 'application/javascript',
      body: `
        ${buildClientSource()}
        export function createClient(){ return window.__qaInstallClient(); }
      `,
    });
  });

  // Backend API (Railway). Cover every /api/* route the frontend calls.
  await page.route('**/api/create-subscription-invoice', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    await page.evaluate((b) => {
      window.__qaCreateSubscriptionInvoiceCalls = window.__qaCreateSubscriptionInvoiceCalls || [];
      window.__qaCreateSubscriptionInvoiceCalls.push(b);
    }, body);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ invoiceUrl: 'https://secure.wayforpay.com/mock-invoice', orderId: 'SUBMOCK', priceUah: body.customPriceUah || 4999 }) });
  });
  // GET /api/onboarding-profile/:sessionId — served from onboarding.js's
  // in-memory session state on the real backend; here it's just whatever
  // the test configured via state.onboardingProfile (null = 404, same as
  // a real expired/missing session).
  await page.route('**/api/onboarding-profile/*', (route) => {
    if (!state.onboardingProfile) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ profile: state.onboardingProfile }) });
  });
  // POST /api/business-setup/suggest — the real backend asks Claude what
  // the business is and which dashboard fields it needs.
  await page.route('**/api/business-setup/suggest', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    await page.evaluate((b) => {
      window.__qaBusinessSetupCalls = window.__qaBusinessSetupCalls || [];
      window.__qaBusinessSetupCalls.push(b);
    }, body);
    if (!state.businessSetup) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'mock failure' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...state.businessSetup, source: 'ai' }) });
  });
  await page.route('**/api/create-subscription-invoice-crypto', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ invoiceUrl: 'https://nowpayments.io/mock-invoice', orderId: 'SUBCMOCK', priceUah: 4999 }) })
  );
  await page.route('**/api/create-trial-invoice', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ invoiceUrl: 'https://secure.wayforpay.com/mock-trial-invoice', orderId: 'TRLMOCK', priceUah: 4999 }) })
  );
  await page.route('**/api/cancel-auto-renew', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, wayforpayConfirmed: false }) })
  );
  await page.route('**/api/notify-signin', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
  // Records every /api/contact call on window.__qaContactCalls (array of
  // parsed request bodies) so tests can assert what was actually posted,
  // and fails on demand (state.failContactForm) to exercise the error path.
  await page.route('**/api/contact', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    await page.evaluate((b) => {
      window.__qaContactCalls = window.__qaContactCalls || [];
      window.__qaContactCalls.push(b);
    }, body);
    if (state.failContactForm) {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'mock failure' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  // Mirrors the real /api/escalations/reply: appends the owner's reply to
  // the matching conversation (so the cabinet's chat history re-render
  // picks it up), and can be made to fail on demand for the error-path test.
  await page.route('**/api/escalations/reply', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    await page.evaluate((b) => {
      window.__qaEscalationReplyCalls = window.__qaEscalationReplyCalls || [];
      window.__qaEscalationReplyCalls.push(b);
    }, body);
    if (state.failEscalationReply) {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'mock failure' }) });
    }
    await page.evaluate((b) => {
      const st = window.__qaState;
      const esc = (st.escalations || []).find((e) => String(e.id) === String(b.escalationId));
      if (esc) {
        const conv = (st.conversations || []).find((c) => c.property_id === b.propertyId && c.channel === esc.channel && c.chat_id === esc.chat_id);
        if (conv) conv.messages = (conv.messages || []).concat([{ role: 'assistant', content: b.message, from_owner: true }]);
      }
    }, body);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  // Mirrors the real owner-authenticated read APIs the cabinet uses for the
  // escalations list and a single escalation's conversation history.
  await page.route((url) => url.pathname === '/api/escalations', async (route) => {
    const propertyId = new URL(route.request().url()).searchParams.get('propertyId');
    const rows = await page.evaluate((pid) => {
      const st = window.__qaState;
      return (st.escalations || [])
        .filter((e) => !e.property_id || e.property_id === pid)
        .slice()
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    }, propertyId);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ escalations: rows }) });
  });
  await page.route((url) => url.pathname === '/api/escalations/history', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const messages = await page.evaluate(({ pid, eid }) => {
      const st = window.__qaState;
      const esc = (st.escalations || []).find((e) => String(e.id) === String(eid));
      if (!esc) return null;
      const conv = (st.conversations || []).find((c) => c.property_id === pid && c.channel === esc.channel && c.chat_id === esc.chat_id);
      return conv ? conv.messages || [] : [];
    }, { pid: params.get('propertyId'), eid: params.get('escalationId') });
    if (messages === null) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages }) });
  });
  // The Conversations tab: same summaries and visible-text filter as the
  // real server (the module is shared, so the mock cannot drift from it).
  const conversationView = require('../../../../staymate-concierge-brain/conversation-view');
  await page.route((url) => url.pathname === '/api/conversations', async (route) => {
    const propertyId = new URL(route.request().url()).searchParams.get('propertyId');
    const rows = await page.evaluate((pid) => (window.__qaState.conversations || [])
      .filter((c) => !c.property_id || c.property_id === pid)
      .slice()
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || ''))), propertyId);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ conversations: conversationView.summarizeConversations(rows) }) });
  });
  await page.route((url) => url.pathname === '/api/conversations/history', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const conv = await page.evaluate(({ pid, channel, chatId }) => (window.__qaState.conversations || [])
      .find((c) => (!c.property_id || c.property_id === pid) && c.channel === channel && String(c.chat_id) === chatId) || null,
    { pid: params.get('propertyId'), channel: params.get('channel'), chatId: params.get('chatId') });
    if (!conv) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: conversationView.visibleMessages(conv.messages) }) });
  });
  // Reminders: same validation module as the real server; recipients are
  // the business's Telegram/Viber conversations.
  const remindersLogic = require('../../../../staymate-concierge-brain/reminders');
  const reminderRecipientsFor = (rows) => conversationView.summarizeConversations(rows.filter((c) => remindersLogic.REMINDER_CHANNELS.includes(c.channel)))
    .map((c) => ({ channel: c.channel, chatId: c.chatId, name: null, preview: c.preview, updatedAt: c.updatedAt }));
  await page.route((url) => url.pathname === '/api/reminders', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') {
      const pid = new URL(req.url()).searchParams.get('propertyId');
      const st = await page.evaluate(() => ({ reminders: window.__qaState.reminders || [], conversations: window.__qaState.conversations || [] }));
      const rows = st.conversations.filter((c) => !c.property_id || c.property_id === pid);
      const list = st.reminders.filter((r) => r.property_id === pid).slice().sort((a, b) => String(b.send_at).localeCompare(String(a.send_at)));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reminders: list, recipients: reminderRecipientsFor(rows) }) });
    }
    const body = JSON.parse(req.postData() || '{}');
    const check = remindersLogic.validateReminderInput(body);
    if (!check.ok) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: check.error }) });
    const reminder = await page.evaluate(({ pid, v }) => {
      const st = window.__qaState;
      const known = (st.conversations || []).some((c) => (!c.property_id || c.property_id === pid) && c.channel === v.channel && String(c.chat_id) === v.chatId);
      if (!known) return null;
      const r = { id: 'r' + ((st.reminders || []).length + 1), property_id: pid, channel: v.channel, chat_id: v.chatId, text: v.text, send_at: v.sendAt, status: 'scheduled' };
      st.reminders = (st.reminders || []).concat([r]);
      return r;
    }, { pid: body.propertyId, v: check.value });
    if (!reminder) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Цей клієнт ще не писав вашому боту.' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reminder }) });
  });
  await page.route((url) => url.pathname === '/api/reminders/cancel', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    const ok = await page.evaluate(({ pid, id }) => {
      const r = (window.__qaState.reminders || []).find((x) => x.id === id && x.property_id === pid && x.status === 'scheduled');
      if (!r) return false;
      r.status = 'cancelled';
      return true;
    }, { pid: body.propertyId, id: body.id });
    return route.fulfill({ status: ok ? 200 : 409, contentType: 'application/json', body: JSON.stringify(ok ? { ok: true } : { error: 'already sent' }) });
  });
  // Mirrors the real /api/escalations/status: resolving closes EVERY open
  // escalation of the same conversation (the AI stays paused while any one
  // is open); reopening touches only the clicked one.
  await page.route('**/api/escalations/status', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    const result = await page.evaluate((b) => {
      window.__qaEscalationStatusCalls = window.__qaEscalationStatusCalls || [];
      window.__qaEscalationStatusCalls.push(b);
      const st = window.__qaState;
      const all = st.escalations || [];
      const esc = all.find((e) => String(e.id) === String(b.escalationId));
      if (!esc) return { notFound: true };
      if (b.status === 'open') {
        esc.status = 'open';
        return { resolvedIds: [] };
      }
      const resolvedIds = [];
      all.forEach((e) => {
        const sameChat = esc.channel && esc.chat_id && e.channel === esc.channel && String(e.chat_id) === String(esc.chat_id);
        if ((sameChat || e.id === esc.id) && e.status !== 'resolved') {
          e.status = 'resolved';
          resolvedIds.push(e.id);
        }
      });
      return { resolvedIds };
    }, body);
    if (result.notFound) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, status: body.status, resolvedIds: result.resolvedIds }) });
  });
  // /api/connect-channel and /api/disconnect-channel are handled by the
  // in-page window.fetch() override in buildClientSource() instead of a
  // page.route here — they need to mutate __qaState (so a later
  // loadChannels() sees the new status), which a static route.fulfill()
  // can't do since it runs outside the page's own JS context.
  await page.route('**/api/rooms/parse-upload', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        source: 'code',
        rooms: [
          { room_type: 'Мок-номер', price_per_night: 1000, capacity: 2, quantity: 1, description: '', amenities: [], uncertain_fields: [], is_duplicate: false },
        ],
      }),
    })
  );

  return state;
}

module.exports = { installBackendMock, DEFAULT_STATE };
