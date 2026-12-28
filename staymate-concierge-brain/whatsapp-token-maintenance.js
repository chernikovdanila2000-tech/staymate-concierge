// Tenant-scoped Meta WhatsApp credential maintenance. No public HTTP route.
// Meta documents 60-day SYSTEM_USER refresh; BISU refresh is not guaranteed.
// Never revoke the old token here, log raw Meta responses, or use a shared token.
const { decryptCredentialsPartial, encryptCredentialsPartial } = require('./channel-crypto');
const DAY = 86400000;
const REFRESH_WINDOW_MS = 14 * DAY;
const CHECK_INTERVAL_MS = DAY;
const REQUIRED_SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging'];
const SYSTEM_TYPES = new Set(['SYSTEM_USER', 'BUSINESS_INTEGRATION_SYSTEM_USER', 'BUSINESS_INTEGRATION_SYSTEM_USER_ACCESS_TOKEN']);
const VALID_ID = /^\d{5,30}$/;
const VALID_SCOPE = /^[a-z][a-z_]{0,79}$/;
const healthStates = new Set(['AVAILABLE', 'LIMITED', 'BLOCKED', 'UNKNOWN']);
const safeInt = (x) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null;
const id = (x) => VALID_ID.test(String(x || '')) ? String(x) : null;
const scope = (x) => typeof x === 'string' && VALID_SCOPE.test(x) ? x : null;
const array = (x) => Array.isArray(x) ? x : [];
const normalizedScopes = (x) => [...new Set(array(x).map(scope).filter(Boolean))].sort();
const jsonEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const knownType = (x) => SYSTEM_TYPES.has(x) || ['USER', 'PAGE', 'APP'].includes(x) ? x : 'UNKNOWN';

class SafeMetaError extends Error {
  constructor(stage, code = null, subcode = null) {
    super('Meta request failed: ' + stage);
    this.stage = stage;
    this.code = safeInt(code);
    this.subcode = safeInt(subcode);
  }
}
function failure(stage, err) {
  return { stage, code: err instanceof SafeMetaError ? err.code : null,
    subcode: err instanceof SafeMetaError ? err.subcode : null };
}
function configReady(config) {
  return Boolean(config && config.appId && config.appSecret && /^v\d+\.\d+$/.test(config.graphVersion || 'v24.0'));
}
async function getGraph(stage, path, params, bearer, config) {
  if (!configReady(config)) throw new SafeMetaError(stage);
  const graphVersion = config.graphVersion || 'v24.0';
  const url = new URL('https://graph.facebook.com/' + graphVersion + '/' + path);
  for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value));
  const headers = bearer ? { Authorization: 'Bearer ' + bearer } : {};
  let response, body;
  try {
    response = await (config.fetchImpl || globalThis.fetch)(url.toString(), {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    body = await response.json();
  } catch {
    // Network errors can include request URLs containing secrets. Discard them.
    throw new SafeMetaError(stage);
  }
  if (!response.ok || body?.error) throw new SafeMetaError(stage, body?.error?.code, body?.error?.error_subcode);
  return body;
}

async function debugToken(token, config) {
  const body = await getGraph('debug_token', 'debug_token', {input_token: token},
    config.appId + '|' + config.appSecret, config);
  const data = body?.data;
  if (!data || typeof data.is_valid !== 'boolean') throw new SafeMetaError('debug_token');
  const granular = array(data.granular_scopes).map(x => ({
    scope: scope(x?.scope), targets: [...new Set(array(x?.target_ids).map(id).filter(Boolean))].sort(),
    unrestricted: !Array.isArray(x?.target_ids),
  })).filter(x=>x.scope).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    isValid: data.is_valid && !data.error,
    appId: id(data.app_id), subject: id(data.user_id), type: knownType(data.type),
    expiresAt: safeInt(data.expires_at), dataAccessExpiresAt: safeInt(data.data_access_expires_at),
    scopes: normalizedScopes(data.scopes), granular,
    errorCode: safeInt(data.error?.code), errorSubcode: safeInt(data.error?.subcode),
  };
}
async function refreshSystemToken(token, config) {
  const data = await getGraph('refresh', 'oauth/access_token', {
    grant_type: 'fb_exchange_token', client_id: config.appId, client_secret: config.appSecret,
    set_token_expires_in_60_days: 'true', fb_exchange_token: token,
  }, null, config);
  if (typeof data?.access_token !== 'string' || !data.access_token) throw new SafeMetaError('refresh');
  return data.access_token;
}

// Read exact WABA membership; never replace a token based only on a successful
// token exchange. Follow cursor values only through our own fixed Graph URL.
async function wabaHasPhone(wabaId, phoneId, token, config) {
  if (!id(wabaId) || !id(phoneId)) return false;
  let after = null;
  const seen = new Set();
  for (let n = 0; n < 50; n++) {
    const params = {fields:'id', limit:100};
    if (after) params.after = after;
    const body = await getGraph('waba_phone_membership', wabaId + '/phone_numbers', params, token, config);
    if (array(body?.data).some(x=>String(x?.id) === phoneId)) return true;
    if (!body?.paging?.next) return false;
    const cursor = body?.paging?.cursors?.after;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || seen.has(cursor)) return false;
    seen.add(cursor); after = cursor;
  }
  return false;
}

function summarizeDebug(data, config) {
  // Only allow-listed type, permission identifiers, timestamps, and error codes.
  // Never return token, app secret, Graph messages, user ID, or granular IDs.
  return {
    valid: data.isValid, sameApp: data.appId === String(config.appId),
    type: data.type, expiresAt: data.expiresAt, dataAccessExpiresAt: data.dataAccessExpiresAt,
    scopes: data.scopes.filter(x=>[...REQUIRED_SCOPES,'business_management'].includes(x)),
    missingScopes: REQUIRED_SCOPES.filter(x=>!data.scopes.includes(x)),
    granularScopes: data.granular.filter(x=>REQUIRED_SCOPES.includes(x.scope))
      .map(x=>({scope:x.scope, targetCount:x.targets.length, unrestricted:x.unrestricted})),
    errorCode: data.errorCode, errorSubcode: data.errorSubcode,
  };
}
function summarizeHealth(health) {
  if (!health || typeof health !== 'object') return null;
  const state = x => healthStates.has(x) ? x : 'UNKNOWN';
  const types = new Set(['WABA','PHONE_NUMBER','BUSINESS','APP','WA_ACCOUNT','MESSAGING_ACCOUNT']);
  return {
    canSendMessage: state(health.can_send_message),
    entities: array(health.entities).map(x=>({
      type: types.has(x?.entity_type) ? x.entity_type : 'UNKNOWN',
      canSendMessage: state(x?.can_send_message),
      errorCodes: array(x?.errors).map(e=>safeInt(e?.error_code)).filter(n=>n !== null),
    })),
  };
}

// This read-only helper never returns IDs (except the exact selected property
// is supplied by the caller), credentials or arbitrary strings from Meta.
async function diagnoseWhatsAppCredentials(stored, config) {
  let token;
  try { token = decryptCredentialsPartial(stored, 'access_token')?.access_token; }
  catch { return {status:'credential_decrypt_failed'}; }
  if (!token || !configReady(config)) return {status:'not_configured'};
  const wabaId = id(stored.waba_id), phoneId = id(stored.phone_number_id);
  const result = {status:'checked', token:null, waba:null, wabaFunding:null, phone:null, membership:null, errors:[]};
  try { result.token = summarizeDebug(await debugToken(token, config), config); }
  catch (err) { result.errors.push(failure('debug_token', err)); }
  if (wabaId) {
    try {
      const body = await getGraph('waba_health', wabaId, {fields:'health_status'}, token, config);
      result.waba = summarizeHealth(body?.health_status);
    } catch (err) { result.errors.push(failure('waba_health', err)); }
    // This read is separate so an unavailable funding field cannot mask health.
    // Funding ID presence is informational; it does not prove billing is ready.
    try {
      const body = await getGraph('waba_funding', wabaId,
        {fields:'primary_funding_id,business_verification_status'}, token, config);
      const verification = new Set(['expired','failed','ineligible','not_verified','pending','pending_need_more_info','pending_submission','rejected','revoked','verified']);
      result.wabaFunding = {
        fundingIdPresent: Object.hasOwn(body || {}, 'primary_funding_id') ? Boolean(id(body.primary_funding_id)) : null,
        businessVerificationStatus: verification.has(body?.business_verification_status) ? body.business_verification_status : null,
      };
    } catch (err) { result.errors.push(failure('waba_funding', err)); }
  }
  if (phoneId) {
    try {
      const body = await getGraph('phone_health', phoneId,
        {fields:'health_status,platform_type,is_on_biz_app'}, token, config);
      result.phone = {
        health: summarizeHealth(body?.health_status),
        cloudApi: body?.platform_type === 'CLOUD_API',
        coexistence: typeof body?.is_on_biz_app === 'boolean' ? body.is_on_biz_app : null,
      };
    } catch (err) { result.errors.push(failure('phone_health', err)); }
  }
  if (wabaId && phoneId) {
    try { result.membership = await wabaHasPhone(wabaId, phoneId, token, config); }
    catch (err) { result.errors.push(failure('waba_phone_membership', err)); }
  }
  return result;
}

function hasRequiredScopes(data) { return REQUIRED_SCOPES.every(x => data.scopes.includes(x)); }
function sameIdentityAndGrant(old, candidate, config) {
  return candidate.isValid && old.appId === String(config.appId) && candidate.appId === old.appId
    && old.subject && candidate.subject === old.subject && candidate.type === old.type
    && hasRequiredScopes(candidate) && jsonEqual(candidate.scopes, old.scopes)
    && jsonEqual(candidate.granular, old.granular);
}

async function maintainTenantToken(row, config, compareAndSwap, now = Date.now()) {
  const original = row?.credentials;
  if (!row?.property_id || row.connected !== true || !original?.access_token_enc || !configReady(config))
    return {status:'skipped'};
  const wabaId = id(original.waba_id), phoneId = id(original.phone_number_id);
  // Legacy manual connections lack a WABA binding: diagnose, but never rotate automatically.
  if (!wabaId || !phoneId) return {status:'missing_asset_binding'};
  const lastChecked = original.token_maintenance?.checked_at;
  if (typeof lastChecked === 'number' && now >= lastChecked && now-lastChecked < CHECK_INTERVAL_MS) return {status:'not_due'};
  let token;
  try { token = decryptCredentialsPartial(original, 'access_token')?.access_token; }
  catch { return {status:'credential_decrypt_failed'}; }
  if (!token) return {status:'missing_token'};
  let inspection;
  const save = async(status, extra={}, replacement=null) => {
    const metadata = {checked_at:now, status, ...extra};
    const updated = replacement === null
      ? {...original, token_maintenance:metadata}
      : encryptCredentialsPartial({...original, access_token:replacement, token_maintenance:metadata}, 'access_token');
    try {
      const saved = await compareAndSwap(row.property_id, original, updated);
      return {status:saved ? status : 'concurrent_change', ...(saved && extra.error ? {error:extra.error} : {})};
    } catch { return {status:'storage_failed'}; }
  };
  try { inspection = await debugToken(token, config); }
  catch (err) {
    return save('inspection_failed', {error:failure('debug_token',err)});
  }
  const summary = summarizeDebug(inspection, config);
  if (!summary.valid || !summary.sameApp) return save('reauthorization_required', {inspection:summary});
  if (!SYSTEM_TYPES.has(inspection.type)) return save('unsupported_token_type', {inspection:summary});
  if (!hasRequiredScopes(inspection)) return save('missing_permissions', {inspection:summary});
  if (inspection.dataAccessExpiresAt > 0 && inspection.dataAccessExpiresAt*1000 <= now)
    return save('reauthorization_required', {inspection:summary});
  if (inspection.expiresAt === 0) return save('non_expiring', {inspection:summary});
  if (inspection.expiresAt === null) return save('unknown_expiry', {inspection:summary});
  if (inspection.expiresAt*1000 <= now) return save('reauthorization_required', {inspection:summary});
  if (inspection.expiresAt*1000 - now > REFRESH_WINDOW_MS) return save('healthy', {inspection:summary});

  try {
    if (!await wabaHasPhone(wabaId, phoneId, token, config)) return save('asset_mismatch', {inspection:summary});
    const candidate = await refreshSystemToken(token, config);
    const checked = await debugToken(candidate, config);
    if (!sameIdentityAndGrant(inspection, checked, config)
      || checked.expiresAt === null || checked.expiresAt <= inspection.expiresAt
      || checked.expiresAt*1000-now <= REFRESH_WINDOW_MS
      || (checked.dataAccessExpiresAt > 0 && checked.dataAccessExpiresAt*1000 <= now)
      || !await wabaHasPhone(wabaId, phoneId, candidate, config)) {
      return save('candidate_rejected', {inspection:summary});
    }
    return save('refreshed', {inspection:summarizeDebug(checked, config), refreshed_at:now}, candidate);
  } catch (err) {
    // Meta may reject the documented system-user refresh for particular BISU
    // configurations. Retain the current encrypted token and retry next day.
    return save('refresh_failed', {inspection:summary,error:failure(err instanceof SafeMetaError ? err.stage : 'refresh',err)});
  }
}

// Atomic compare-and-swap on the exact prior JSONB credentials; a concurrent
// reconnect, disconnect, or refresh cannot overwrite a newer tenant token.
function createChannelTokenStore(supabase) {
  return {
    async listPage(after,limit=100) {
      let q=supabase.from('channels').select('property_id,credentials,connected')
        .eq('channel_type','whatsapp').eq('connected',true).order('property_id',{ascending:true}).limit(limit);
      if (after) q=q.gt('property_id',after);
      const {data,error}=await q;
      if (error) throw new Error('whatsapp_channel_list_failed');
      return data || [];
    },
    async compareAndSwap(propertyId, expected, updated) {
      const {data,error}=await supabase.from('channels').update({credentials:updated})
        .eq('property_id',propertyId).eq('channel_type','whatsapp').eq('connected',true)
        .eq('credentials',JSON.stringify(expected)).select('property_id').maybeSingle();
      if (error) throw new Error('whatsapp_channel_update_failed');
      return Boolean(data);
    },
  };
}
function createTokenMaintenanceCycle({supabase, config, logger=console}) {
  const store=createChannelTokenStore(supabase);
  let running=false;
  return async function run() {
    if (running || !configReady(config)) return;
    running=true;
    const counts={}; let after=null;
    try {
      for (;;) {
        const rows=await store.listPage(after);
        if (!rows.length) break;
        for (const row of rows) {
          let status;
          try { status=(await maintainTenantToken(row,config,store.compareAndSwap)).status; }
          catch { status='unexpected_failure'; }
          counts[status]=(counts[status]||0)+1;
        }
        after=rows[rows.length-1].property_id;
        if (!after || rows.length<100) break;
      }
      if (Object.keys(counts).length) logger.log('[whatsapp token maintenance]',counts);
    } catch { logger.error('[whatsapp token maintenance] cycle failed'); }
    finally { running=false; }
    return counts;
  };
}
// Exceptional one-time test-hotel recovery. The candidate is the pre-existing
// app-owned system token, not a general onboarding/refresh/fallback mechanism.
// Exact asset IDs are operator-provided at invocation so they need not appear
// in the public repository. The function hard-limits the only writable tenant.
const DESIGNATED_TEST_PROPERTY = 'test-hotel-x8ok';
async function recoverDesignatedTestToken({row, expectedWaba, expectedPhone, expectedPaidAccount,
  candidate, config, compareAndSwap, apply=false, now=Date.now()}) {
  if (row?.property_id !== DESIGNATED_TEST_PROPERTY || row.connected !== true)
    return {status:'wrong_or_disconnected_test_property'};
  const old = row.credentials;
  const wabaId=id(expectedWaba), phoneId=id(expectedPhone), paidId=id(expectedPaidAccount);
  if (!wabaId || !phoneId || !paidId || paidId===wabaId || paidId===phoneId
    || wabaId===phoneId || id(old?.waba_id)!==wabaId || id(old?.phone_number_id)!==phoneId
    || !old?.access_token_enc || !candidate || !configReady(config)) {
    return {status:'binding_or_configuration_mismatch'};
  }
  let current;
  try { current=decryptCredentialsPartial(old,'access_token')?.access_token; }
  catch { return {status:'credential_decrypt_failed'}; }
  if (!current) return {status:'missing_current_token'};
  const checks={sameApp:false,validSystemToken:false,nonExpiring:false,
    requiredPermissions:false,wabaPhoneMembership:false,paidAccountAccessible:false,phoneAccessible:false};
  try {
    const previous=await debugToken(current,config);
    if (!previous.isValid || previous.appId!==String(config.appId)
      || !hasRequiredScopes(previous) || !await wabaHasPhone(wabaId,phoneId,current,config)) {
      return {status:'current_binding_not_verified',checks};
    }
    const next=await debugToken(candidate,config);
    checks.sameApp=next.appId===String(config.appId);
    checks.validSystemToken=next.isValid && next.type==='SYSTEM_USER';
    checks.nonExpiring=next.expiresAt===0;
    checks.requiredPermissions=hasRequiredScopes(next);
    if (!checks.sameApp || !checks.validSystemToken || !checks.nonExpiring || !checks.requiredPermissions)
      return {status:'candidate_not_eligible',checks};
    const waba=await getGraph('test_waba', wabaId, {fields:'id'}, candidate, config);
    checks.wabaPhoneMembership=id(waba?.id)===wabaId && await wabaHasPhone(wabaId,phoneId,candidate,config);
    const paid=await getGraph('test_paid_account', paidId, {fields:'id'}, candidate, config);
    checks.paidAccountAccessible=id(paid?.id)===paidId;
    const phone=await getGraph('test_phone', phoneId, {fields:'id'}, candidate, config);
    checks.phoneAccessible=id(phone?.id)===phoneId;
    if (!checks.wabaPhoneMembership || !checks.paidAccountAccessible || !checks.phoneAccessible)
      return {status:'candidate_asset_access_unverified',checks};
    if (current===candidate) return {status:'already_installed',checks};
    if (!apply) return {status:'dry_run_ready',checks};
    const updated=encryptCredentialsPartial({...old,access_token:candidate,
      token_source:'operator_test_only',
      token_maintenance:{checked_at:now,status:'non_expiring',inspection:summarizeDebug(next,config)}},'access_token');
    const saved=await compareAndSwap(DESIGNATED_TEST_PROPERTY,old,updated);
    return {status:saved?'applied':'concurrent_change',checks};
  } catch(err) {
    return {status:'recovery_validation_or_storage_failed',checks,
      error:failure(err instanceof SafeMetaError?err.stage:'recovery',err)};
  }
}

module.exports = {diagnoseWhatsAppCredentials, maintainTenantToken, createChannelTokenStore, createTokenMaintenanceCycle,
  recoverDesignatedTestToken, DESIGNATED_TEST_PROPERTY,
  REFRESH_WINDOW_MS,CHECK_INTERVAL_MS};
