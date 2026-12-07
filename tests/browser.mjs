import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { InterlockService } from '../server/application/interlock-service.js';
import { createHttpServer } from '../server/transport/http.js';

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: 'chrome' }),
});
let clock = Date.now();
const service = InterlockService.open({ filename: ':memory:', clock: () => clock });
const junction = (id) => service.getSnapshot(id);
const step = (ms) => {
  clock += ms;
  service.runControllerCycle();
};
service.start();
step(800);
step(2000);
const server = createHttpServer(service);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const displayed = (locator) => locator.waitFor({ state: 'visible' });
  const notice = (text) => displayed(page.getByRole('status').filter({ hasText: text }));
  const currentCommand = () =>
    displayed(
      page
        .locator('.control-body .hint')
        .filter({ hasText: junction('A').pending.command_id + ' ·' }),
    );
  const shot = async (name) => {
    if (!process.env.SCREENSHOT_DIR) return;
    mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({
      path: join(process.env.SCREENSHOT_DIR, name + '.png'),
      fullPage: true,
    });
  };
  await page.goto('http://127.0.0.1:' + server.address().port);
  await displayed(page.getByRole('heading', { name: 'Live intersection' }));
  await button('+ Add vehicle').click();
  await notice('Vehicle arrival');
  assert.equal(junction('A').pending.phase, 'NS_GREEN');
  step(800);
  await displayed(page.locator('.phase-strip').getByText('NS green', { exact: true }).nth(1));
  await button('Controller').click();
  await page.getByRole('switch', { name: 'Automatic acknowledgments', checked: true }).click();
  await notice('Simulator updated');
  await displayed(page.getByRole('switch', { name: 'Automatic acknowledgments', checked: false }));
  await button('Operator').click();
  await page.getByLabel('Requested approach').selectOption('EAST');
  await button('Request manual green').click();
  await notice('Manual green request');
  assert.equal(junction('A').desired_state, 'NS_YELLOW');
  await button('Controller').click();
  await button('Schedule delayed ACK').click();
  await notice('scheduled');
  step(1500);
  assert.equal(junction('A').actual_state, 'NS_YELLOW');
  step(5000);
  await currentCommand();
  await button('Send NACK').click();
  await displayed(page.getByRole('alert').filter({ hasText: 'Fail-safe active' }));
  await button('Recover controller').click();
  await notice('Recovery requested');
  await currentCommand();
  await button('Send ACK').click();
  await notice('Ack response');
  step(5000);
  // Observe the new command, then acknowledge its exact fence.
  await displayed(page.locator('.control-body .hint').filter({ hasText: 'All red' }));
  await button('Send ACK').click();
  await notice('Ack response');
  step(2000);
  assert.equal(junction('A').fault, null);
  await page.getByRole('switch', { name: 'Automatic acknowledgments', checked: false }).click();
  await notice('Simulator updated');
  step(800);
  assert.equal(junction('A').actual_state, 'EW_GREEN');
  await button('Operator').click();
  await button('Return to automatic').click();
  await notice('Manual lease released');
  await button('Run concurrent stress test').click();
  await notice('duplicate');
  assert.ok(
    junction('A').vehicles.some((v) => v.vehicle_type === 'EMERGENCY'),
  );
  await page.getByLabel('Filter type').selectOption('DUPLICATE_EVENT');
  await displayed(page.getByRole('button', { name: /Duplicate event/i }));
  await page.getByRole('button', { name: /Duplicate event/i }).click();
  assert.match(await page.locator('pre').innerText(), /event_id/);
  await button('Traffic').click();
  await page.getByLabel('Approach', { exact: true }).selectOption('EAST');
  await page.getByRole('button', { name: /Clear first vehicle/ }).click();
  await notice('Vehicle cleared');
  await page.getByLabel('Filter type').selectOption('');
  await shot('desktop');
  await button('+ New junction').click();
  await page.getByLabel('Junction ID', { exact: true }).fill('B');
  await page.getByLabel('Display name').fill('Receiving bay');
  await button('Create junction').click();
  await page.waitForFunction(
    () => document.querySelector('.junction-picker select')?.value === 'B',
  );
  await displayed(page.getByRole('img', { name: /North: requested RED, last confirmed UNKNOWN/ }));
  assert.equal(junction('B').id, 'B');
  await button('+ New junction').click();
  await page.getByLabel('Junction ID', { exact: true }).fill('B');
  await page.getByLabel('Display name').fill('Repeat');
  await button('Create junction').click();
  await displayed(page.getByRole('alert').filter({ hasText: 'in use' }));
  await button('Close').click();
  await page.getByLabel('Active junction').selectOption('A');
  await displayed(page.getByRole('heading', { name: 'Live intersection' }));
  await page.route('**/api/junctions/A', (route) => route.abort());
  await displayed(page.getByRole('alert').filter({ hasText: 'Backend unavailable' }));
  assert.equal(await button('+ Add vehicle').isDisabled(), true);
  await page.unroute('**/api/junctions/A');
  await page
    .getByRole('alert')
    .filter({ hasText: 'Backend unavailable' })
    .waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot('mobile');
  assert.deepEqual(errors, []);
  console.log('Desktop and mobile browser checks passed.');
} finally {
  await browser.close();
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  service.close();
}
