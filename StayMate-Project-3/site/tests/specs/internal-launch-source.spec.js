const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

test('the retired launch board and its frontend JavaScript are no longer published', async ({ request }) => {
  for (const url of ['/internal/launch/', '/internal/launch/index.html', '/internal/launch/app.js']) {
    const response = await request.get(url);
    expect(response.status(), url).toBe(404);
    expect(await response.text()).not.toContain('Вход владельца');
  }
});

test('retiring the board leaves the public website, onboarding and cabinet available', async ({ request }) => {
  for (const url of ['/', '/onboard.html', '/cabinet/', '/internal-mono-test/']) {
    expect((await request.get(url)).status(), url).toBe(200);
  }
});

test('Netlify publish directory is pinned in repository configuration', () => {
  const configPath = path.resolve(__dirname, '../../../../netlify.toml');
  const config = fs.readFileSync(configPath, 'utf8');
  expect(config).toContain('publish = "StayMate-Project-3/site"');
});
