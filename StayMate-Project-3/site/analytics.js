(() => {
  'use strict';
  const ID = 'G-9CVN049HK7';
  const KEY = 'stayai.analytics.consent.v1';
  const pages = {'/':'Home','/index.html':'Home','/features.html':'Features','/how-it-works.html':'How it works','/pricing.html':'Pricing','/contacts.html':'Contacts','/privacy.html':'Privacy'};
  const pagePath = location.pathname.endsWith('/') && location.pathname !== '/' ? location.pathname.slice(0,-1) : location.pathname;
  const canonical = Object.hasOwn(pages,pagePath) ? pagePath : pagePath+'.html';
  if (!Object.hasOwn(pages, canonical)) return;
  const allowedSources = new Set(['instagram','ig','facebook','fb','tiktok','threads','x','twitter','linkedin','youtube','yt','telegram','ga4_test']);
  const url = new URL(location.origin + canonical);
  const q = new URLSearchParams(location.search);
  const source = (q.get('utm_source') || '').toLowerCase();
  if (allowedSources.has(source)) {
    url.searchParams.set('utm_source', source);
    if (q.get('utm_medium') === 'social') url.searchParams.set('utm_medium','social');
    for (const key of ['utm_campaign','utm_content']) {
      const val = q.get(key) || '';
      // Only project-defined marketing labels: never arbitrary URL or user input.
      if (/^(?:bio|link_in_bio|organic|profile|stayai|launch|pizza|pizzeria|autoservice|hotel|night|clinic|retail|carousel|demo|test)(?:[-_](?:[0-9]{1,8}|reel|short|post|video|carousel|bio|demo|v[0-9]{1,2}))*$/i.test(val)) url.searchParams.set(key,val.toLowerCase());
    }
  }
  let referrer = '';
  try { const u = new URL(document.referrer); if (u.protocol === 'https:' || u.protocol === 'http:') referrer = u.origin + '/'; } catch {}
  let state = '';
  try { state = localStorage.getItem(KEY) || ''; } catch {}
  let loaded = false;
  const disableKey = 'ga-disable-' + ID;
  window[disableKey] = state !== 'granted';
  function start() {
    if (loaded || state !== 'granted') return;
    loaded = true;
    window[disableKey] = false;
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function(){window.dataLayer.push(arguments);};
    window.gtag('consent','default',{analytics_storage:'granted',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});
    window.gtag('js', new Date());
    const context = {page_location:url.href,page_referrer:referrer,page_title:'StayAI | '+pages[canonical]};
    window.gtag('config', ID, {...context,send_page_view:false,allow_google_signals:false,allow_ad_personalization_signals:false});
    window.gtag('event','page_view',context);
    const tag = document.createElement('script');
    tag.async = true; tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + ID;
    document.head.appendChild(tag);
  }
  function clearCookies() {
    for (const item of document.cookie.split(';')) {
      const name = item.split('=')[0].trim();
      if (/^_ga(?:_|$)/.test(name)) {
        for (const domain of ['', '; domain='+location.hostname, '; domain=.'+location.hostname]) document.cookie = name+'=; Max-Age=0; path=/'+domain+'; SameSite=Lax';
      }
    }
  }
  const strings = {
    uk:{title:'Аналітика сайту',body:'За вашою згодою Google Analytics допомагає зрозуміти, звідки приходять відвідувачі. Це необов’язково.',accept:'Дозволити аналітику',reject:'Відхилити',settings:'Налаштування аналітики',privacy:'Політика конфіденційності'},
    en:{title:'Website analytics',body:'With your consent, Google Analytics helps us understand where visitors come from. This is optional.',accept:'Allow analytics',reject:'Decline',settings:'Analytics settings',privacy:'Privacy policy'}
  };
  const lang = () => { try{return localStorage.getItem('stayMateLang') === 'en' ? 'en':'uk';}catch{return 'uk';} };
  const panel = document.createElement('section'); panel.id='stayai-analytics-consent'; panel.setAttribute('aria-label','Analytics preferences');
  panel.style.cssText='display:none;position:fixed;bottom:12px;left:12px;right:12px;margin:auto;max-width:560px;z-index:1000;background:var(--surface,#18191c);color:var(--ink,#f2f2f0);border:1px solid var(--line-strong,#555);border-radius:14px;padding:14px 16px;font:14px/1.45 system-ui,sans-serif;box-shadow:0 8px 30px #0005;box-sizing:border-box';
  const title=document.createElement('strong'), body=document.createElement('p'), row=document.createElement('div'), allow=document.createElement('button'), deny=document.createElement('button'), privacy=document.createElement('a'), settings=document.createElement('button');
  row.style.cssText='display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px';
  for(const b of [allow,deny]) { b.type='button';b.style.cssText='border:1px solid var(--line-strong,#888);color:inherit;background:transparent;padding:8px 12px;border-radius:8px;font:inherit;cursor:pointer'; }
  privacy.href='/privacy.html';privacy.style.cssText='text-decoration:underline;color:inherit;font-size:12px';
  settings.type='button';settings.style.cssText='background:transparent;border:0;color:inherit;text-decoration:underline;font:inherit;cursor:pointer;padding:4px 0';
  const refreshLabels=()=>{const t=strings[lang()];title.textContent=t.title;body.textContent=t.body;allow.textContent=t.accept;deny.textContent=t.reject;settings.textContent=t.settings;privacy.textContent=t.privacy;panel.setAttribute('aria-label',t.title);};
  const close=()=> {panel.style.display='none';};
  function choose(next) {
    state=next; try {localStorage.setItem(KEY,next);} catch {}
    if(next==='granted') { if(loaded){window[disableKey]=false;window.gtag('consent','update',{analytics_storage:'granted'});} else start(); }
    else {window[disableKey]=true; if(loaded) window.gtag('consent','update',{analytics_storage:'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'}); clearCookies();}
    close();
  }
  allow.addEventListener('click',()=>choose('granted'));
  deny.addEventListener('click',()=>choose('denied'));
  settings.addEventListener('click',()=>{refreshLabels();panel.style.display='block';deny.focus();});
  row.append(allow,deny,privacy); panel.append(title,body,row);document.body.appendChild(panel);
  const footer=document.querySelector('footer'); if(footer) footer.appendChild(settings);
  refreshLabels(); if(!state)panel.style.display='block';else if(state==='granted')start();
  document.addEventListener('click',e=>{if(e.target.closest?.('[data-lang]'))setTimeout(refreshLabels,0);});
})();