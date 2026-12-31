// The phone test page on a phone-sized browser. It has to pass what works and, just as much, fail what doesn't.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { chromium, devices, webkit } from 'playwright';
const root = path.resolve(import.meta.dirname, '..'), port = 21000 + Math.floor(Math.random() * 9000), url = `http://127.0.0.1:${port}/`;
let server;
const start = async () => {
  server = spawn(process.execPath, ['examples/phone-test/server.mjs'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { server.stdout.once('data', resolve); server.once('exit', code => reject(new Error(`the server stopped: ${code}`))); });
};
const crash = () => new Promise(resolve => { server.removeAllListeners('exit'); server.once('exit', resolve); server.kill('SIGKILL'); });
try {
  for (const name of (process.env.ENGINES ?? 'chromium,webkit').split(',')) {
    await start();
    const browser = await { chromium, webkit }[name].launch();
    try {
      const errors = [], page = await (await browser.newContext(name === 'webkit' ? devices['iPhone 15'] : devices['Pixel 7'])).newPage();
      page.on('pageerror', e => errors.push(String(e))); await page.goto(url);
      const online = () => page.waitForFunction(() => window.__phone?.client.status === 'online', null, { timeout: 15000 });
      const step = async during => {
        await online(); const n = await page.evaluate(() => __phone.run.results.length); await page.click('button:text-is("Start")'); await page.waitForTimeout(1200);
        await during?.(); await page.click('#card button.main'); await page.waitForFunction(k => __phone.run.results.length > k, n, { timeout: 40000 });
        return page.evaluate(() => __phone.run.results.at(-1));
      };
      let r = await step(); assert.ok(r.pass && !r.drops && r.typical < 200, JSON.stringify(r)); assert.equal(r.wires.at(-1), process.env.RTC === '1' ? 'WebRTC' : 'WebSocket');
      r = await step(() => page.evaluate(() => { __phone.client.simulateDrop(); })); assert.ok(r.pass && r.drops, JSON.stringify(r));
      r = await step(async () => { await page.reload(); await online(); await page.waitForTimeout(1500); }); assert.ok(r.pass && r.reloads === 1, `the phone threw the page away: ${JSON.stringify(r)}`);
      r = await step(async () => { await crash(); await start(); await page.waitForTimeout(500); await online(); }); assert.ok(!r.pass && !r.same, `a new player is a failure: ${JSON.stringify(r)}`);
      r = await step(async () => { await page.evaluate(() => { __phone.run.up += 3; }); await page.waitForTimeout(1500); }); assert.ok(!r.pass && r.same && r.lost === 3, `so are lost events: ${JSON.stringify(r)}`);
      await page.click('button:text-is("Skip")'); await page.click('button:text-is("Skip")');
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-mid.png'), fullPage: true });
      await page.click('button:text-is("Skip")'); const report = await page.inputValue('#report');
      assert.match(report, /3 passed, 2 failed, 3 skipped/); assert.match(report, /4\. .*FAIL, came back as a NEW player/); assert.ok(!report.includes('127.0.0.1'));
      if (process.env.SHOT) { await page.screenshot({ path: process.env.SHOT, fullPage: true }); console.log(report); }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the screen');
      await page.click('text=Start over'); await page.waitForFunction(() => window.__phone?.run.results.length === 0 && __phone.client.status === 'online'); assert.deepEqual(errors, []);
      console.log(JSON.stringify({ engine: name, pass: true }));
    } finally { await browser.close(); await crash(); }
  }
} finally { server?.kill('SIGKILL'); }
