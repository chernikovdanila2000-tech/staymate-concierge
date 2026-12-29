'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

const MAX_TEXT_BYTES = 16 * 1024;
const MAX_VOICE_SECONDS = 30;
const PCM_SAMPLE_RATE = 16000;
const MAX_VOICE_BYTES = 44 + PCM_SAMPLE_RATE * 2 * MAX_VOICE_SECONDS;
const MAX_VOICE_BODY_BYTES = MAX_VOICE_BYTES + 16 * 1024;
const ID = /^[a-zA-Z0-9_-]{12,96}$/;
const QUOTA_ERROR = 'Безкоштовний ліміт демочату вичерпано. Підключіть StayAI, щоб продовжити.';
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
    if (error || typeof data?.allowed !== 'boolean' || !Number.isInteger(data.remaining) || data.remaining<0 || data.remaining>5 || !Number.isInteger(data.voice_remaining) || data.voice_remaining<0 || data.voice_remaining>3) {
      throw new Error('Invalid quota response');
    }
    if (!data.allowed) {
      const reason = data.reason;
      return {status:429, error:reason === 'network_minute' ? 'Забагато запитів. Спробуйте за хвилину.' :
        ['voice_day','voice_lifetime'].includes(reason) ? 'Вичерпано безкоштовний ліміт голосового вводу. Напишіть повідомлення текстом.' :
        reason === 'network_day' ? 'Ліміт демочату для цієї мережі вичерпано. Спробуйте завтра або підключіть StayAI.' : QUOTA_ERROR,
        remaining:data.remaining,voiceRemaining:data.voice_remaining, reason, retryAfter:data.retry_after};
    }
    return {status:200, remaining:data.remaining,voiceRemaining:data.voice_remaining, sessionKey:identity.sessionKey};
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
    error:admission.error, remaining:admission.remaining,voiceRemaining:admission.voiceRemaining, reason:admission.reason
  }, headers);
}

// Demo only: accept a canonical PCM WAV instead of trusting compressed
// audio headers/duration provided by an anonymous user. Exact bytes bound
// playback duration and avoid sending any hidden chunks to the STT provider.
function validateDemoWav(audio) {
  if(!Buffer.isBuffer(audio)||audio.length<46||audio.length>MAX_VOICE_BYTES) return null;
  if(audio.toString('ascii',0,4)!=='RIFF'||audio.toString('ascii',8,12)!=='WAVE'||
    audio.toString('ascii',12,16)!=='fmt '||audio.toString('ascii',36,40)!=='data') return null;
  if(audio.readUInt32LE(4)!==audio.length-8||audio.readUInt32LE(16)!==16||
    audio.readUInt16LE(20)!==1||audio.readUInt16LE(22)!==1||
    audio.readUInt32LE(24)!==PCM_SAMPLE_RATE||audio.readUInt32LE(28)!==PCM_SAMPLE_RATE*2||
    audio.readUInt16LE(32)!==2||audio.readUInt16LE(34)!==16||
    audio.readUInt32LE(40)!==audio.length-44||(audio.length-44)%2!==0) return null;
  return (audio.length-44)/(PCM_SAMPLE_RATE*2);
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

module.exports = {validateDemoWav,MAX_VOICE_SECONDS,readBoundedBody,MAX_TEXT_BYTES,MAX_VOICE_BYTES,MAX_VOICE_BODY_BYTES,UNAVAILABLE,networkAddress,getDemoIdentity,admitDemo,rejectAdmission};
