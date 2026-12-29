const { test, expect } = require('@playwright/test');
const { installBackendMock } = require('../helpers/mockBackend');

test.describe('AI onboarding — onboard.html chat', () => {
  test('the chat consults without premature conversion or an AI-generated price card', async ({ page }) => {
    await page.route('**/api/onboarding-chat', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          reply: 'StayAI відповідатиме клієнтам вашої кавʼярні в Instagram і Telegram. Тарифи — на сторінці «Тарифи».',
          profile: { business_name: 'Кавʼярня "Дім"' },
          // even if an old server still sent a quote, the page must not offer it
          priceProposal: { priceUah: 4999, justification: 'old' },
        }),
      })
    );

    await page.goto('/onboard.html');
    await expect(page.locator('h1')).toHaveText('Запитайте про StayAI');
    await page.fill('#obInput', 'У мене маленька кавʼярня');
    await page.click('#obSend');

    await expect(page.locator('.ob-msg.ai').last()).toContainText('Instagram і Telegram');
    await expect(page.locator('.ob-price-card,.ob-conversion-card')).toHaveCount(0);
    await expect(page.locator('.ob-fixed-plan a[href="cabinet/"]')).toBeVisible();
    await expect(page.locator('.ob-fixed-plan a[href="pricing.html"]')).toBeVisible();
  });

  test('public demo shows lifetime remainder, keeps visitor identity after reload and stops at quota', async ({ page }) => {
    const ids = [];
    await page.route('**/api/onboarding-chat', async route => {
      ids.push(route.request().postDataJSON());
      return route.fulfill({ status: ids.length===1?200:429, contentType:'application/json',body:JSON.stringify(ids.length===1?
        {reply:'Привіт!',remaining:1}:{error:'Безкоштовний ліміт демочату вичерпано.',remaining:0,reason:'visitor_lifetime'})});
    });
    await page.goto('/onboard.html');
    await page.fill('#obInput','Привіт');
    await page.click('#obSend');
    await expect(page.locator('[role=status]')).toContainText('1 із 5');
    await page.reload();
    await page.fill('#obInput','Питання');
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Безкоштовний ліміт');
    expect(ids[0].visitorId).toHaveLength(48);
    expect(ids[0].visitorId).toEqual(ids[1].visitorId);
    await expect(page.locator('#obInput')).toBeDisabled();
    await expect(page.locator('#obMic')).toBeDisabled();
    await expect(page.locator('.ob-fixed-plan a[href="cabinet/"]')).toBeHidden();
    await expect(page.locator('.ob-fixed-plan a[href="pricing.html"]')).toBeHidden();
    await expect(page.getByRole('link',{name:'Обрати тариф'})).toHaveAttribute('href','pricing.html');
    await expect(page.locator('.ob-body > :last-child')).toHaveAttribute('id','obConversionCard');
  });

  test('after the fifth AI reply a prominent mobile CTA appears; reload uses no API and binds completion to the visitor', async ({ page }) => {
    await page.setViewportSize({width:375,height:667});
    let calls=0;
    await page.route('**/api/onboarding-chat',route=>{
      calls++;
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({reply:'Відповідь '+calls,remaining:5-calls,voiceRemaining:3})});
    });
    await page.goto('/onboard.html');
    for(let i=1;i<=5;i++) {
      await page.fill('#obInput','Запит '+i);
      await page.click('#obSend');
      await expect(page.locator('.ob-msg.ai').last()).toHaveText('Відповідь '+i);
      if(i<5) await expect(page.locator('#obConversionCard')).toHaveCount(0);
    }
    const card=page.locator('#obConversionCard');
    await expect(card).toBeVisible();
    await expect(card).toBeInViewport();
    await expect(card.locator('xpath=preceding-sibling::*[1]')).toHaveText('Відповідь 5');
    await expect(card.getByRole('link',{name:'Обрати тариф'})).toHaveAttribute('href','pricing.html');
    await expect(card.getByRole('link',{name:'Обрати тариф'})).toBeInViewport();
    await expect(card.locator('a')).toHaveCount(1);
    await expect(page.locator('#obPlanLinks')).toBeHidden();
    expect(await card.getByRole('link',{name:'Обрати тариф'}).evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    for(const control of ['#obInput','#obMic','#obSend']) await expect(page.locator(control)).toBeDisabled();
    expect(calls).toBe(5);
    expect(new URL(page.url()).pathname).toBe('/onboard.html');
    await page.reload();
    await expect(card).toBeVisible();
    await expect(page.locator('#obInput')).toBeDisabled();
    await expect(page.locator('#obMic')).toBeDisabled();
    await expect(page.locator('#obSend')).toBeDisabled();
    await expect(page.locator('[role=status]')).toContainText('0 із 5');
    expect(calls).toBe(5);
    // A different server identity must not inherit the previous browser's UX flag.
    await page.evaluate(()=>localStorage.setItem('stayai_demo_visitor_v1','abcdefghijklmno1234567890'));
    await page.reload();
    await expect(card).toHaveCount(0);
    await expect(page.locator('#obInput')).toBeEnabled();
    await expect(page.locator('#obMic')).toBeEnabled();
    await expect(page.locator('#obPlanLinks')).toBeVisible();
    expect(calls).toBe(5);
  });

  test('temporary network limits do not persist or display a conversion card', async ({page})=>{
    await page.route('**/api/onboarding-chat',route=>route.fulfill({status:429,contentType:'application/json',body:JSON.stringify({error:'Спробуйте за хвилину.',reason:'network_minute',remaining:4,voiceRemaining:3})}));
    await page.goto('/onboard.html');
    await page.fill('#obInput','Привіт');await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Спробуйте за хвилину.');
    await expect(page.locator('#obConversionCard')).toHaveCount(0);
    await expect(page.locator('#obInput')).toBeEnabled();
    await page.reload();
    await expect(page.locator('#obConversionCard')).toHaveCount(0);
    await expect(page.locator('#obInput')).toBeEnabled();
  });

  // Headless Chromium has no microphone: stand in for getUserMedia and
  // MediaRecorder so the page's own record/stop/upload flow runs as-is.
  function fakeRecorderScript() {
    return ({ speech, mime='webm', fallback=false }) => {
      window.__qaMediaRequests = 0;
      window.__qaTrackStops = 0;
      window.__qaSpeechStarts=0;
      // Russian is the phone UI language; this must NOT force ASR to Russian.
      Object.defineProperty(navigator,'language',{configurable:true,value:'ru-RU'});
      Object.defineProperty(navigator,'languages',{configurable:true,value:['ru-RU','en-US']});
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: async () => {
          window.__qaMediaRequests++;
          await new Promise(resolve=>setTimeout(resolve,40));
          return { getTracks: () => [{ stop() { window.__qaTrackStops++; } }] };
        } },
      });
      window.AudioContext=class {
        constructor(){this.state='running';this.sampleRate=16000;this.destination={};}
        async resume(){this.state='running';}
        async decodeAudioData(){if(window.__qaDecodeError)throw Error('decode');return {duration:1};}
        createMediaStreamSource(){return {connect(){},disconnect(){}};}
        createScriptProcessor(){
          const node={connect(){},disconnect(){}};
          window.__qaPcmNode=node;return node;
        }
        createGain(){return {gain:{value:1},connect(){},disconnect(){}};}
        createBuffer(_channels,samples,rate){const data=new Float32Array(samples);return {duration:samples/rate,getChannelData:()=>data};}
        async close(){this.state='closed';}
      };
      window.OfflineAudioContext=class {
        constructor(_channels,samples){this.samples=samples;this.destination={};}
        createBufferSource(){return {connect(){},start(){}};}
        async startRendering(){return {getChannelData:()=>new Float32Array(this.samples)};}
      };
      window.MediaRecorder = class {
        static isTypeSupported(type){return mime==='mp4'?type==='audio/mp4':type.startsWith('audio/webm');}
        constructor(stream,opts) { this.state = 'inactive'; this.mimeType = mime==='mp4'?'':'audio/webm'; this.listeners = {}; window.__qaRecorder=this;window.__qaMimeChoice=opts?.mimeType; }
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
        start() { this.state = 'recording'; }
        stop() {
          if(this.state==='inactive') throw new Error('Already inactive');
          this.state = 'inactive';
          // A real recorder emits its final data and stop events asynchronously.
          setTimeout(()=>{
            (this.listeners.dataavailable || []).forEach((fn) => fn({ data: new Blob(window.__qaEmptyRecording?[]:['voice'], { type: mime==='mp4'?'audio/mp4':'audio/webm' }) }));
            (this.listeners.stop || []).forEach((fn) => fn());
          },50);
        }
      };
      if(fallback) delete window.MediaRecorder;
      if (speech === 'none') {
        delete window.SpeechRecognition;
        delete window.webkitSpeechRecognition;
        return;
      }
      // Any invocation would steal iOS's microphone and force a fixed locale.
      class FakeSpeech {
        constructor() { window.__qaSpeechStarts++; }
        start() { throw Error('Competing recognizer must not run'); }
      }
      window.SpeechRecognition = FakeSpeech;
      window.webkitSpeechRecognition = FakeSpeech;
    };
  }

  async function routeOnboarding(page) {
    const calls = { chat: 0, chatMessages: [], voice: [] };
    await page.route('**/api/onboarding-chat', (route) => {
      calls.chat += 1;
      calls.chatMessages.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reply: 'ok', profile: {} }) });
    });
    await page.route('**/api/onboarding-voice', (route) => {
      calls.voice.push(route.request().postData() || '');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: 'В мене СТО, 20 машин на день' }) });
    });
    return calls;
  }

  test('mic again: use original audio with Auto instead of Russian OS language; stop leaves text for review', async ({ page }) => {
    await page.addInitScript(fakeRecorderScript({ speech: 'live' }), { speech: 'live' });
    const calls = await routeOnboarding(page);

    await page.goto('/onboard.html');
    await expect(page.locator('#obVoiceLanguage')).toHaveValue('auto');
    await page.fill('#obInput', 'Привіт.');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);

    await expect(page.locator('#obVoiceIndicator')).toBeVisible();
    await expect(page.locator('#obInput')).toHaveValue('Привіт.');
    expect(await page.evaluate(()=>window.__qaSpeechStarts)).toBe(0);
    expect(await page.evaluate(()=>navigator.language)).toBe('ru-RU');

    await page.click('#obMic');
    await expect(page.locator('#obMic')).not.toHaveClass(/rec/);
    // Only the actual server transcription becomes the message, preserving typed text.
    await expect(page.locator('#obInput')).toHaveValue('Привіт. В мене СТО, 20 машин на день');
    expect(calls.voice).toHaveLength(1);
    // No language is forced — the server detects it from the recording.
    expect(calls.voice[0]).not.toContain('name="language"');
    expect(calls.voice[0]).toContain('name="visitorId"');
    expect(calls.voice[0]).toContain('name="sessionId"');
    expect(calls.chat).toBe(0);
    await expect(page.locator('.ob-msg.user')).toHaveCount(0);

    await page.click('#obSend');
    await expect(page.locator('.ob-msg.user')).toContainText('В мене СТО, 20 машин на день');
    expect(calls.chat).toBe(1);
  });

  test('mic without browser speech recognition (e.g. Firefox): no draft, but the server text still lands in the input unsent', async ({ page }) => {
    await page.addInitScript(fakeRecorderScript({ speech: 'none' }), { speech: 'none' });
    const calls = await routeOnboarding(page);

    await page.goto('/onboard.html');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.click('#obMic');

    await expect(page.locator('#obInput')).toHaveValue('В мене СТО, 20 машин на день');
    expect(calls.voice).toHaveLength(1);
    expect(calls.chat).toBe(0);
  });

  for(const speech of ['live','none']) {
    test('Send while recording stops and transcribes exactly once ('+speech+')',async({page})=>{
      await page.addInitScript(fakeRecorderScript({speech}),{speech});
      const calls=await routeOnboarding(page);
      await page.setViewportSize({width:390,height:844});
      await page.goto('/onboard.html');
      await page.fill('#obInput','Привіт.');
      await page.evaluate(()=>{const mic=document.getElementById('obMic');mic.click();mic.click();});
      await expect(page.locator('#obMic')).toHaveClass(/rec/);
      await expect(page.locator('#obSend')).toBeEnabled();
      await expect(page.locator('#obSend')).toHaveAccessibleName('Завершити запис і надіслати');
      expect(await page.evaluate(()=>window.__qaMediaRequests)).toBe(1);
      expect(await page.evaluate(()=>window.__qaSpeechStarts)).toBe(0);
      await page.evaluate(()=>{const send=document.getElementById('obSend');send.click();send.click();});
      await expect(page.locator('#obVoiceIndicator')).toBeHidden();
      await expect(page.locator('.ob-msg.ai').last()).toHaveText('ok');
      await expect(page.locator('.ob-msg.user')).toHaveCount(1);
      await expect(page.locator('.ob-msg.user')).toHaveText('Привіт. В мене СТО, 20 машин на день');
      expect(calls.voice).toHaveLength(1);
      expect(calls.chat).toBe(1);
      expect(calls.chatMessages[0].message).toBe('Привіт. В мене СТО, 20 машин на день');
      expect(calls.voice[0]).toContain(calls.chatMessages[0].visitorId);
      expect(calls.voice[0]).toContain(calls.chatMessages[0].sessionId);
      expect(await page.evaluate(()=>window.__qaTrackStops)).toBe(1);
      await expect(page.locator('#obInput')).toHaveValue('');
      await expect(page.locator('#obMic')).not.toHaveClass(/rec/);
    });
  }

  test('Send can use the last voice allowance and final chat turn then shows a single tariff button',async({page})=>{
    await page.addInitScript(fakeRecorderScript({speech:'none'}),{speech:'none'});
    await page.route('**/api/onboarding-voice',route=>route.fulfill({
      status:200,contentType:'application/json',body:JSON.stringify({text:'Вітаю',remaining:1,voiceRemaining:0})
    }));
    let chats=0;
    await page.route('**/api/onboarding-chat',route=>{
      chats++;
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({reply:'Остання відповідь',remaining:0,voiceRemaining:0})});
    });
    await page.goto('/onboard.html');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toHaveText('Остання відповідь');
    await expect(page.getByRole('link',{name:'Обрати тариф'})).toHaveAttribute('href','pricing.html');
    await expect(page.locator('#obConversionCard a')).toHaveCount(1);
    await expect(page.locator('#obPlanLinks')).toBeHidden();
    expect(chats).toBe(1);
  });

  test('failed auto-send preserves typed text and does not spend a chat turn',async({page})=>{
    await page.addInitScript(fakeRecorderScript({speech:'live'}),{speech:'live'});
    let chats=0;
    await page.route('**/api/onboarding-chat',route=>{chats++;return route.abort();});
    await page.route('**/api/onboarding-voice',route=>route.fulfill({
      status:503,contentType:'application/json',body:JSON.stringify({error:'Спробуйте ще раз.'})
    }));
    await page.goto('/onboard.html');
    await page.fill('#obInput','Мій текст');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toHaveText('Спробуйте ще раз.');
    await expect(page.locator('#obInput')).toHaveValue('Мій текст');
    await expect(page.locator('#obInput')).toBeEditable();
    await expect(page.locator('.ob-msg.user')).toHaveCount(0);
    expect(chats).toBe(0);
  });

  test('empty recording and microphone denial recover without charging a voice or chat attempt',async({page})=>{
    await page.addInitScript(fakeRecorderScript({speech:'none'}),{speech:'none'});
    const calls=await routeOnboarding(page);
    await page.goto('/onboard.html');
    await page.evaluate(()=>{window.__qaEmptyRecording=true;});
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Запис порожній');
    await expect(page.locator('#obInput')).toBeEditable();
    expect(await page.evaluate(()=>window.__qaTrackStops)).toBe(1);
    await page.evaluate(()=>{navigator.mediaDevices.getUserMedia=async()=>{throw Error('denied');};});
    await page.click('#obMic');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Не вдалося отримати доступ до мікрофона');
    await expect(page.locator('#obMic')).toBeEnabled();
    await expect(page.locator('#obInput')).toBeEditable();
    expect(calls.chat).toBe(0);
    expect(calls.voice).toHaveLength(0);
  });

  for (const width of [320,375,390,430]) {
    test('mobile layout at '+width+'px wraps long messages without sideways scroll',async({browser})=>{
      const context=await browser.newContext({viewport:{width,height:667},isMobile:true,hasTouch:true,deviceScaleFactor:2});
      const page=await context.newPage();
      try {
        const longMessage='https://example.com/'+'довге'.repeat(120);
        await page.route('**/api/onboarding-chat',route=>route.fulfill({
          status:200,contentType:'application/json',body:JSON.stringify({reply:longMessage+'\\n'.repeat(30)+'Кінець',remaining:0,voiceRemaining:2})
        }));
        await page.goto('/onboard.html');
        await expect(page.locator('#obInput')).toBeVisible();
        const before=await page.evaluate(()=>{
          const el=document.getElementById('obInput');
          return {size:parseFloat(getComputedStyle(el).fontSize), viewport:document.querySelector('meta[name=viewport]').content};
        });
        expect(before.size).toBeGreaterThanOrEqual(16);
        expect(before.viewport).not.toMatch(/user-scalable=no|maximum-scale/);
        await page.fill('#obInput',longMessage);
        await page.click('#obSend');
        await expect(page.locator('#obConversionCard')).toBeVisible();
        const layout=await page.evaluate(()=>{
          const root=document.documentElement;
          const chat=document.getElementById('obBody');
          const boxes=[...document.querySelectorAll('.wrap,.ob-foot,.ob-msg,.ob-conversion-card,.ob-conversion-primary')].map(el=>{
            const r=el.getBoundingClientRect();
            return {left:r.left,right:r.right,overflow:el.scrollWidth-el.clientWidth};
          });
          return {vw:root.clientWidth,rootOverflow:root.scrollWidth-root.clientWidth,chatOverflow:chat.scrollWidth-chat.clientWidth,boxes,pageScrollable:root.scrollHeight>root.clientHeight};
        });
        expect(layout.vw).toBe(width);
        expect(layout.rootOverflow).toBeLessThanOrEqual(1);
        expect(layout.chatOverflow).toBeLessThanOrEqual(1);
        expect(layout.pageScrollable).toBe(true);
        for(const box of layout.boxes){
          expect(box.left).toBeGreaterThanOrEqual(-1);
          expect(box.right).toBeLessThanOrEqual(width+1);
          expect(box.overflow).toBeLessThanOrEqual(1);
        }
        await expect(page.getByRole('link',{name:'Обрати тариф'})).toBeInViewport();
      } finally { await context.close(); }
    });
  }

  for(const [language,expected] of [['uk','Добрий день, чи є вільні номери?'],['ru','Здравствуйте, есть свободные номера?'],['en','Is a room available?']]){
    test('optional '+language+' language uses exact STT hint and original words',async({page})=>{
      await page.addInitScript(fakeRecorderScript(),{speech:'live'});
      let raw,chat;
      await page.route('**/api/onboarding-voice',route=>{
        raw=route.request().postData();
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({text:expected})});
      });
      await page.route('**/api/onboarding-chat',route=>{
        chat=route.request().postDataJSON().message;
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({reply:'ok'})});
      });
      await page.goto('/onboard.html');
      await page.selectOption('#obVoiceLanguage',language);
      await page.reload();
      await expect(page.locator('#obVoiceLanguage')).toHaveValue(language);
      await page.click('#obMic');
      await expect(page.locator('#obMic')).toHaveClass(/rec/);
      await expect(page.locator('#obVoiceLanguage')).toBeDisabled();
      await page.click('#obSend');
      await expect(page.locator('.ob-msg.ai').last()).toHaveText('ok');
      expect(raw).toContain('name="language"'+String.fromCharCode(13,10,13,10)+language);
      expect(chat).toBe(expected);
      expect(await page.evaluate(()=>window.__qaSpeechStarts)).toBe(0);
    });
  }

  test('Safari MP4 native recording sends exact canonical WAV and never uses Web Speech',async({page})=>{
    await page.addInitScript(fakeRecorderScript(),{speech:'live',mime:'mp4'});
    const calls=await routeOnboarding(page);
    await page.goto('/onboard.html');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    expect(await page.evaluate(()=>window.__qaMimeChoice)).toBe('audio/mp4');
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toHaveText('ok');
    expect(calls.voice[0]).toContain('RIFF');
    expect(calls.voice[0]).toContain('WAVEfmt ');
    expect(calls.voice[0]).not.toContain('name="language"');
    expect(calls.chatMessages[0].message).toBe('В мене СТО, 20 машин на день');
    expect(await page.evaluate(()=>window.__qaSpeechStarts)).toBe(0);
  });

  test('without MediaRecorder, browser captures PCM from the same mic and uploads canonical WAV',async({page})=>{
    await page.addInitScript(fakeRecorderScript(),{speech:'live',fallback:true});
    const calls=await routeOnboarding(page);
    await page.goto('/onboard.html');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.evaluate(()=>window.__qaPcmNode.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(16000)}}));
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toHaveText('ok');
    expect(calls.voice[0]).toContain('RIFF');
    expect(calls.chat).toBe(1);
    expect(await page.evaluate(()=>window.__qaMediaRequests)).toBe(1);
    expect(await page.evaluate(()=>window.__qaTrackStops)).toBe(1);
    expect(await page.evaluate(()=>window.__qaSpeechStarts)).toBe(0);
  });

  test('native audio conversion failure is safe and leaves typing available without a provider call',async({page})=>{
    await page.addInitScript(fakeRecorderScript(),{speech:'live',mime:'mp4'});
    const calls=await routeOnboarding(page);
    await page.goto('/onboard.html');
    await page.evaluate(()=>{window.__qaDecodeError=true;});
    await page.fill('#obInput','Мій текст');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.click('#obSend');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Не вдалося підготувати запис');
    await expect(page.locator('#obInput')).toHaveValue('Мій текст');
    await expect(page.locator('#obInput')).toBeEditable();
    expect(calls.voice).toHaveLength(0);
    expect(calls.chat).toBe(0);
  });

  test('voice-only limit leaves text available; actual visitor exhaustion via voice shows conversion',async({page})=>{
    await page.addInitScript(fakeRecorderScript({speech:'none'}),{speech:'none'});
    let calls=0;
    await page.route('**/api/onboarding-voice',route=>{
      calls++;
      return route.fulfill({status:429,contentType:'application/json',body:JSON.stringify({error:'Вичерпано ліміт.',reason:calls===1?'voice_lifetime':'visitor_lifetime',remaining:calls===1?2:0,voiceRemaining:0})});
    });
    await page.goto('/onboard.html');
    await page.click('#obMic');await expect(page.locator('#obMic')).toHaveClass(/rec/);await page.click('#obMic');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Вичерпано ліміт.');
    await expect(page.locator('#obMic')).toBeDisabled();
    await expect(page.locator('#obInput')).toBeEnabled();
    await expect(page.locator('#obConversionCard')).toHaveCount(0);
    await page.reload();
    await page.click('#obMic');await expect(page.locator('#obMic')).toHaveClass(/rec/);await page.click('#obMic');
    await expect(page.locator('#obConversionCard')).toBeVisible();
    await expect(page.locator('#obInput')).toBeDisabled();
    await page.reload();
    await expect(page.locator('#obConversionCard')).toBeVisible();
    expect(calls).toBe(2);
  });

  test('mic review: provider errors preserve typed text and report failure', async ({ page }) => {
    await page.addInitScript(fakeRecorderScript(), { speech: 'live' });
    await page.route('**/api/onboarding-voice', (route) =>
      route.fulfill({ status:400,contentType:'application/json',body:JSON.stringify({error:'Не вдалося розпізнати голос.'}) })
    );
    await page.goto('/onboard.html');
    await page.fill('#obInput','Мій текст');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);
    await page.click('#obMic');
    await expect(page.locator('.ob-msg.ai').last()).toHaveText('Не вдалося розпізнати голос.');
    await expect(page.locator('#obInput')).toHaveValue('Мій текст');
    await expect(page.locator('#obInput')).toBeEditable();
  });

});

test.describe('Cabinet — no account before the business is described', () => {
  test('an old ?ob= link from the chat still lands on the "describe your business" form', async ({ page }) => {
    await installBackendMock(page, {
      session: { user: { id: 'u1', email: 'owner@example.com', created_at: new Date().toISOString() } },
      property: null,
      onboardingProfile: { business_name: 'Кавʼярня "Дім"', business_type: 'кавʼярня', proposedPriceUah: 4999 },
    });

    await page.goto('/cabinet/?ob=sess-123');

    await expect(page.locator('#onboardScreen')).toBeVisible();
    await expect(page.locator('#obAiScreen')).toHaveCount(0);
    const st = await page.evaluate(() => window.__qaState);
    expect(st.property).toBeNull();
  });
});
