'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

const MAX_TEXT_BYTES = 16 * 1024;
const MAX_VOICE_BYTES = 1024 * 1024;
const MAX_VOICE_BODY_BYTES = MAX_VOICE_BYTES + 16 * 1024;
const ID = /^[a-zA-Z0-9_-]{12,96}$/;
const QUOTA_ERROR = 'Денний ліміт демочату вичерпано. Спробуйте завтра або підключіть StayAI.';
const UNAVAILABLE = 'Демочат тимчасово недоступний. Спробуйте пізніше або підключіть StayAI.';

function networkAddress(req, env = process.env) {
  // Railway's documented proxy-provided client address. Trust it ONLY on an
  // ingress verified to overwrite the header; otherwise use the socket peer.
  const edge = env.STAYAI_DEMO_TRUST_RAILWAY_IP === 'true' && env.RAILWAY_SERVICE_ID;
  const header = req.headers['x-real-ip'];
  let address = edge && typeof header === 'string' && net.isIP(header) ? header : req.socket?.remoteAddress;
  if (typeof address !== 'string') return 'unknown';
  if (address.startsWith('::ffff:') && net.isIP(address.slice(7)) === 4) address = address.slice(7);
  if (net.isIP(address) === 4) return address;
  if (net.isIP(address) !== 6) return 'unknown';
  // URL canonicalizes IPv6 (including embedded IPv4), then take the /64
  // prefix so rotation of a per-device IPv6 suffix cannot reset the throttle.
  try {
    const ipv6 = new URL('http://[' + address + ']/').hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/i.exec(ipv6);
    if (mapped) {
      return [parseInt(mapped[1],16)>>8,parseInt(mapped[1],16)&255,
        parseInt(mapped[2],16)>>8,parseInt(mapped[2],16)&255].join('.');
    }
    const [left, right] = ipv6.split('::');
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const words = right === undefined ? head : [...head, ...Array(8-head.length-tail.length).fill('0'), ...tail];
    return words.slice(0,4).map(w => w.padStart(4,'0')).join(':') + '::/64';
  } catch { return 'unknown'; }
}

function getDemoIdentity(req, visitorId, sessionId, env=process.env) {
  const key = env.STAYAI_DEMO_QUOTA_HMAC_KEY || env.SUPABASE_KEY;
  if (!key) throw new Error('Demo quota hashing key unavailable');
  if (visitorId !== undefined && (typeof visitorId !== 'string' || !ID.test(visitorId))) {
    return null;
  }
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !ID.test(sessionId))) {
    return null;
  }
  const hash = (...parts) => crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  const networkKey = hash('demo-network-v1', networkAddress(req, env));
  // Older cached clients lack visitorId: deliberately use a stable per-network
  // bucket instead of allowing changing sessionIds to reset their allowance.
  const visitorKey = hash('demo-visitor-v1', visitorId || networkKey);
  return { networkKey, visitorKey, sessionKey: sessionId ? hash('demo-session-v1', visitorKey, sessionId) : null };
}

async function admitDemo({ req, visitorId, sessionId, kind, supabase, env=process.env }) {
  let identity;
  try { identity=getDemoIdentity(req,visitorId,sessionId,env); }
  catch { return {status:503,error:UNAVAILABLE}; }
  if (!identity || (kind === 'text' && !identity.sessionKey)) return {status:400, error:'Некоректний ідентифікатор демочату.'};
  try {
    const {data,error} = await supabase.rpc('stayai_consume_demo_quota', {
      p_visitor_key:identity.visitorKey, p_network_key:identity.networkKey, p_kind:kind,
    });
    if (error || typeof data?.allowed !== 'boolean' || !Number.isInteger(data.remaining)) {
      throw new Error('Invalid quota response');
    }
    if (!data.allowed) {
      const reason = data.reason;
      return {status:429, error:reason === 'network_minute' ? 'Забагато запитів. Спробуйте за хвилину.' :
        reason === 'voice_day' ? 'На сьогодні вичерпано ліміт голосового вводу. Напишіть повідомлення текстом.' :
        reason === 'network_day' ? 'Ліміт демочату для цієї мережі вичерпано. Спробуйте завтра або підключіть StayAI.' : QUOTA_ERROR,
        remaining:data.remaining, reason, retryAfter:data.retry_after};
    }
    return {status:200, remaining:data.remaining, sessionKey:identity.sessionKey};
  } catch {
    // Fail closed for demo only. Do not fall back to an unmetered paid request.
    console.error('[demo-quota] Admission unavailable');
    return {status:503,error:UNAVAILABLE};
  }
}

function rejectAdmission(res, sendJson, corsHeaders, admission) {
  const headers = {...corsHeaders};
  if (admission.retryAfter) headers['Retry-After'] = String(admission.retryAfter);
  return sendJson(res, admission.status, {
    error:admission.error, remaining:admission.remaining, reason:admission.reason
  }, headers);
}

function readBoundedBody(req, maxBytes) {
  return new Promise((resolve,reject)=>{
    let size=0, chunks=[], settled=false;
    const fail=(error)=>{ if(!settled){settled=true; chunks=[]; reject(error);} };
    const tooLarge=()=>Object.assign(new Error('Body too large'),{status:413});
    if(Number(req.headers['content-length'])>maxBytes) fail(tooLarge());
    req.on('data',chunk=>{
      if(settled) return;
      size+=chunk.length;
      if(size>maxBytes) return fail(tooLarge());
      chunks.push(chunk);
    });
    req.on('end',()=>{if(!settled){settled=true;resolve(Buffer.concat(chunks));}});
    req.on('error',fail);
    req.on('aborted',()=>fail(new Error('Request aborted')));
  });
}

module.exports = {readBoundedBody,MAX_TEXT_BYTES,MAX_VOICE_BYTES,MAX_VOICE_BODY_BYTES,UNAVAILABLE,networkAddress,getDemoIdentity,admitDemo,rejectAdmission};
