const { loadConfig } = require('../src/config');

test('refuses to start with a missing, short or example secret', () => {
  for (const secret of [undefined, 'short', 'replace-me-with-a-long-random-value']) {
    expect(() => loadConfig({ GITHUB_WEBHOOK_SECRET: secret })).toThrow();
  }
  expect(loadConfig({ GITHUB_WEBHOOK_SECRET: 'x'.repeat(32) }).webhookPort).toBe(4001);
});
