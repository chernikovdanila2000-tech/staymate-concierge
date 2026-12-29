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
    await expect(page.locator('.ob-fixed-plan a[href="cabinet/"]')).toBeVisible();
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
    await expect(card.getByRole('link',{name:'Підключити StayAI'})).toHaveAttribute('href','cabinet/');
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
  function fakeRecorderScript({ speech }) {
    return ({ speech }) => {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
      });
      window.AudioContext=class {
        async decodeAudioData(){return {duration:1};}
        async close(){}
      };
      window.OfflineAudioContext=class {
        constructor(_channels,samples){this.samples=samples;this.destination={};}
        createBufferSource(){return {connect(){},start(){}};}
        async startRendering(){return {getChannelData:()=>new Float32Array(this.samples)};}
      };
      window.MediaRecorder = class {
        constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; this.listeners = {}; }
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
        start() { this.state = 'recording'; }
        stop() {
          this.state = 'inactive';
          (this.listeners.dataavailable || []).forEach((fn) => fn({ data: new Blob(['voice'], { type: 'audio/webm' }) }));
          (this.listeners.stop || []).forEach((fn) => fn());
        }
      };
      if (speech === 'none') {
        delete window.SpeechRecognition;
        delete window.webkitSpeechRecognition;
        return;
      }
      // Fake browser speech recognition the test drives via window.__qaSpeak.
      class FakeSpeech {
        constructor() { window.__qaSpeech = this; this.started = false; }
        start() { this.started = true; }
        stop() { this.started = false; setTimeout(() => this.onend && this.onend(), 0); }
      }
      window.SpeechRecognition = FakeSpeech;
      window.webkitSpeechRecognition = FakeSpeech;
      // results: [[text, isFinal], ...] — the full result list, like the real API.
      window.__qaSpeak = (results, resultIndex = 0) => {
        const list = results.map(([text, isFinal]) => Object.assign([{ transcript: text }], { isFinal }));
        window.__qaSpeech.onresult({ resultIndex, results: list });
      };
    };
  }

  async function routeOnboarding(page) {
    const calls = { chat: 0, voice: [] };
    await page.route('**/api/onboarding-chat', (route) => {
      calls.chat += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reply: 'ok', profile: {} }) });
    });
    await page.route('**/api/onboarding-voice', (route) => {
      calls.voice.push(route.request().postData() || '');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: 'В мене СТО, 20 машин на день' }) });
    });
    return calls;
  }

  test('mic: a live draft appears WHILE speaking, then the server text (language auto-detected) replaces it; nothing is sent until the user sends it', async ({ page }) => {
    await page.addInitScript(fakeRecorderScript({ speech: 'live' }), { speech: 'live' });
    const calls = await routeOnboarding(page);

    await page.goto('/onboard.html');
    await expect(page.locator('#obLang')).toHaveCount(0);
    await page.fill('#obInput', 'Привіт.');
    await page.click('#obMic');
    await expect(page.locator('#obMic')).toHaveClass(/rec/);

    // Draft words show up immediately while speaking.
    await page.evaluate(() => window.__qaSpeak([['у мене сто', false]]));
    await expect(page.locator('#obInput')).toHaveValue('Привіт. у мене сто');
    await page.evaluate(() => window.__qaSpeak([['у мене СТО,', true], [' двадцять', false]]));
    await expect(page.locator('#obInput')).toHaveValue('Привіт. у мене СТО, двадцять');

    await page.click('#obMic');
    await expect(page.locator('#obMic')).not.toHaveClass(/rec/);
    // The accurate server text replaces the draft (typed text kept).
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

  test('mic: when the browser stops its recognizer after a pause (Safari), the draft keeps going and keeps earlier words', async ({ page }) => {
    await page.addInitScript(fakeRecorderScript({ speech: 'live' }), { speech: 'live' });
    await routeOnboarding(page);

    await page.goto('/onboard.html');
    await page.click('#obMic');
    await page.evaluate(() => window.__qaSpeak([['у мене СТО', true]]));
    const first = await page.evaluate(() => window.__qaSpeech);
    // The browser ends the session on its own while we're still recording.
    await page.evaluate(() => window.__qaSpeech.onend());
    await expect.poll(() => page.evaluate(() => window.__qaSpeech.started)).toBe(true);
    expect(await page.evaluate((f) => window.__qaSpeech !== f, first)).toBe(true);
    await page.evaluate(() => window.__qaSpeak([['двадцять машин', false]]));
    await expect(page.locator('#obInput')).toHaveValue('у мене СТО двадцять машин');
  });

  test('voice-only limit leaves text available; actual visitor exhaustion via voice shows conversion',async({page})=>{
    await page.addInitScript(fakeRecorderScript({speech:'none'}),{speech:'none'});
    let calls=0;
    await page.route('**/api/onboarding-voice',route=>{
      calls++;
      return route.fulfill({status:429,contentType:'application/json',body:JSON.stringify({error:'Вичерпано ліміт.',reason:calls===1?'voice_lifetime':'visitor_lifetime',remaining:calls===1?2:0,voiceRemaining:0})});
    });
    await page.goto('/onboard.html');
    await page.click('#obMic');await page.click('#obMic');
    await expect(page.locator('.ob-msg.ai').last()).toContainText('Вичерпано ліміт.');
    await expect(page.locator('#obMic')).toBeDisabled();
    await expect(page.locator('#obInput')).toBeEnabled();
    await expect(page.locator('#obConversionCard')).toHaveCount(0);
    await page.reload();
    await page.click('#obMic');await page.click('#obMic');
    await expect(page.locator('#obConversionCard')).toBeVisible();
    await expect(page.locator('#obInput')).toBeDisabled();
    await page.reload();
    await expect(page.locator('#obConversionCard')).toBeVisible();
    expect(calls).toBe(2);
  });

  test('mic: if the server transcription fails, the live draft is kept instead of being lost', async ({ page }) => {
    await page.addInitScript(fakeRecorderScript({ speech: 'live' }), { speech: 'live' });
    await page.route('**/api/onboarding-voice', (route) =>
      route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Сервис распознавания не смог обработать голосовое сообщение.' }) })
    );

    await page.goto('/onboard.html');
    await page.click('#obMic');
    await page.evaluate(() => window.__qaSpeak([['у мене СТО', true]]));
    await page.click('#obMic');

    await expect(page.locator('#obMic')).not.toHaveClass(/rec/);
    await expect(page.locator('#obInput')).toHaveValue('у мене СТО');
    await expect(page.locator('#obInput')).toBeEnabled();
    await expect(page.locator('.ob-msg.ai', { hasText: 'Сервис распознавания' })).toHaveCount(0);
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
