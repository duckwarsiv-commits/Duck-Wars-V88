'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Stripe = require('stripe');
const {createPaymentServer, readConfig} = require('./server');

// Offline fixtures only. These are not Stripe account credentials or real links.
const SIGNING_SECRET = 'whsec_LocalFixtureSecretNoStripeAccount';
const PLAYER = 'player_test_12345';
const LINKS = {
  ambot: {id: 'plink_AimFixture', url: 'https://buy.stripe.com/test_AimFixture'},
  autofire: {id: 'plink_AutoFixture', url: 'https://buy.stripe.com/test_AutoFixture'},
  starter: {id: 'plink_CoinsFixture', url: 'https://buy.stripe.com/test_CoinsFixture'},
  thanksgiving: {id: 'plink_LimitedFixture', url: 'https://buy.stripe.com/test_LimitedFixture'}
};

async function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckwars-test-'));
  const env = {PAYMENT_LINKS_JSON: JSON.stringify(LINKS), STRIPE_WEBHOOK_SECRET: SIGNING_SECRET,
    DUCK_WARS_ENABLE_TEST_PAYMENTS: 'true', DUCK_WARS_TEST_STORE_FILE: path.join(dir, 'payments.test.json'),
    ...options.env};
  const app = createPaymentServer({env, fileSystem: options.fileSystem || fs});
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => { await new Promise(resolve => app.server.close(resolve)); fs.rmSync(dir, {recursive: true, force: true}); });
  async function request(route, body, player = PLAYER) {
    const response = await fetch(base + route, {method: body === undefined ? 'GET' : 'POST',
      headers: {'Content-Type': 'application/json', 'X-Duck-Player': player},
      body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  }
  async function webhook(event, badSignature = false) {
    const payload = JSON.stringify(event);
    const header = Stripe.webhooks.generateTestHeaderString({payload, secret: SIGNING_SECRET});
    const response = await fetch(base + '/api/stripe/webhook', {method: 'POST',
      headers: {'Stripe-Signature': badSignature ? header + 'bad' : header}, body: payload});
    return {status: response.status, body: await response.json()};
  }
  return {...app, env, request, webhook};
}

function event(item = 'ambot', overrides = {}) {
  const cents = item === 'thanksgiving' ? 7000 : item === 'autofire' ? 400 : 99;
  return {id: 'evt_localfixture', object: 'event', type: 'checkout.session.completed', livemode: false,
    data: {object: {id: 'cs_test_LocalFixture123', object: 'checkout.session', mode: 'payment', livemode: false,
      payment_link: LINKS[item].id, client_reference_id: PLAYER, payment_status: 'paid',
      currency: 'usd', amount_subtotal: cents, amount_total: cents,
      total_details: {amount_tax: 0, amount_discount: 0, amount_shipping: 0}, metadata: {item}, ...overrides}}};
}

test('checkout is off by default and requires explicit test mode', async t => {
  const app = await setup(t, {env: {DUCK_WARS_ENABLE_TEST_PAYMENTS: ''}});
  const config = await app.request('/api/config');
  assert.equal(config.body.checkoutEnabled, false);
  assert.equal(config.body.mode, 'test');
  assert.equal(config.body.livemode, false);
  assert.equal((await app.request('/api/checkout', {item: 'ambot', mode: 'test'})).status, 503);
  assert.equal((await app.request('/api/checkout', {item: 'ambot'})).status, 400);
  assert.deepEqual(app.snapshot().players, {});
});

test('enabled checkout returns only the configured test Payment Link contract', async t => {
  const app = await setup(t);
  const response = await app.request('/api/checkout', {item: 'ambot', mode: 'test'});
  assert.equal(response.status, 200);
  assert.equal(response.body.checkoutKind, 'payment_link');
  assert.equal(response.body.paymentLinkId, LINKS.ambot.id);
  assert.equal(response.body.mode, 'test');
  assert.equal(response.body.livemode, false);
  const url = new URL(response.body.url);
  assert.equal(url.origin, 'https://buy.stripe.com');
  assert.equal(url.pathname, '/test_AimFixture');
  assert.equal(url.searchParams.get('client_reference_id'), PLAYER);
  assert.equal((await app.request('/api/me')).body.playerId, PLAYER);
});

test('configuration rejects live URLs, unrelated hosts, ambiguous maps and unsafe storage', () => {
  const urls = ['https://buy.stripe.com/LiveFixture', 'https://buy.stripe.com.evil.invalid/test_X',
    'http://buy.stripe.com/test_X', 'https://buy.stripe.com/test_X?discount=1',
    'https://user:pass@buy.stripe.com/test_X', 'https://buy.stripe.com/test_X#fragment'];
  for (const url of urls) assert.throws(() => readConfig({PAYMENT_LINKS_JSON: JSON.stringify({ambot: {id: LINKS.ambot.id, url}})}));
  assert.throws(() => readConfig({PAYMENT_LINKS_JSON: '{'}));
  assert.throws(() => readConfig({PAYMENT_LINKS_JSON: JSON.stringify({ambot: LINKS.ambot, autofire: LINKS.ambot})}));
  assert.throws(() => readConfig({DUCK_WARS_TEST_STORE_FILE: '/tmp/payments.json'}));
});

test('signed correct pass payment with tax grants the matching entitlement and restores it', async t => {
  const app = await setup(t);
  const payment = event('ambot', {amount_total: 106, total_details: {amount_tax: 7, amount_shipping: 0, amount_discount: 0}});
  assert.equal((await app.webhook(payment)).status, 200);
  assert.deepEqual((await app.request('/api/me')).body.entitlements, ['ambot']);
  assert.equal((await app.request('/api/checkout', {mode: 'test', item: 'ambot'})).status, 409);
  const restarted = createPaymentServer({env: app.env});
  assert.deepEqual(restarted.snapshot().players[PLAYER].entitlements, ['ambot']);
});

test('signed events with wrong mode, link, product, identity or amount cannot grant anything', async t => {
  const app = await setup(t);
  const cases = [
    ['live event', e => { e.livemode = true; }],
    ['unknown event mode', e => { delete e.livemode; }],
    ['live session', e => { e.data.object.livemode = true; }],
    ['unknown session mode', e => { delete e.data.object.livemode; }],
    ['live session id', e => { e.data.object.id = 'cs_live_Bad'; }],
    ['unrelated link', e => { e.data.object.payment_link = 'plink_Unrelated'; }],
    ['metadata item override', e => { e.data.object.metadata.item = 'goldpass'; }],
    ['wrong player metadata', e => { e.data.object.metadata.playerId = 'player_someone_else'; }],
    ['missing player reference', e => { delete e.data.object.client_reference_id; }],
    ['reserved player key', e => { e.data.object.client_reference_id = 'constructor'; }],
    ['wrong currency', e => { e.data.object.currency = 'eur'; }],
    ['underpayment', e => { e.data.object.amount_total = 1; }],
    ['wrong quantity or subtotal', e => { e.data.object.amount_subtotal = 198; e.data.object.amount_total = 198; }],
    ['wrong total tax', e => { e.data.object.total_details.amount_tax = 10; }],
    ['discount', e => { e.data.object.total_details.amount_discount = 1; }],
    ['shipping', e => { e.data.object.total_details.amount_shipping = 100; }]
  ];
  for (const [label, modify] of cases) await t.test(label, async () => {
    const payment = event(); modify(payment);
    assert.equal((await app.webhook(payment)).status, 400);
    assert.deepEqual(app.snapshot().players, {});
    assert.deepEqual(app.snapshot().fulfilledSessions, {});
  });
});

test('invalid signature is rejected before fulfillment', async t => {
  const app = await setup(t);
  assert.equal((await app.webhook(event(), true)).status, 400);
  assert.deepEqual(app.snapshot().fulfilledSessions, {});
});

test('unpaid completion waits for paid asynchronous event', async t => {
  const app = await setup(t);
  const unpaid = event('autofire', {payment_status: 'unpaid'});
  assert.equal((await app.webhook(unpaid)).body.pending, true);
  assert.deepEqual(app.snapshot().players, {});
  const paid = event('autofire'); paid.type = 'checkout.session.async_payment_succeeded';
  assert.equal((await app.webhook(paid)).body.fulfilled, true);
  assert.deepEqual((await app.request('/api/me')).body.entitlements, ['autofire']);
});

test('webhook replay creates one coin grant and claims only the matching player grant', async t => {
  const app = await setup(t);
  const payment = event('starter');
  await Promise.all([app.webhook(payment), app.webhook(payment), app.webhook(payment)]);
  let me = (await app.request('/api/me')).body;
  assert.equal(me.grants.length, 1);
  assert.equal(me.grants[0].amount, 500);
  const grantId = me.grants[0].id;
  await app.request('/api/claim', {mode: 'test', grantIds: [grantId]}, 'player_different_123');
  assert.equal((await app.request('/api/me')).body.grants.length, 1);
  await app.request('/api/claim', {mode: 'test', grantIds: [grantId]});
  await app.request('/api/claim', {mode: 'test', grantIds: [grantId]});
  assert.equal((await app.request('/api/me')).body.grants.length, 0);
  assert.equal(Object.keys(app.snapshot().fulfilledSessions).length, 1);
});

test('failed persistence returns retryable error without poisoning replay state', async t => {
  let fail = true;
  const failingFs = Object.create(fs);
  failingFs.renameSync = (...args) => { if (fail) throw new Error('simulated disk failure'); return fs.renameSync(...args); };
  const app = await setup(t, {fileSystem: failingFs});
  const payment = event('starter');
  assert.equal((await app.webhook(payment)).status, 503);
  assert.deepEqual(app.snapshot().players, {});
  assert.deepEqual(app.snapshot().fulfilledSessions, {});
  fail = false;
  assert.equal((await app.webhook(payment)).body.fulfilled, true);
  assert.equal((await app.webhook(payment)).body.duplicate, true);
  assert.equal((await app.request('/api/me')).body.grants.length, 1);
  fail = true;
  const grantId = (await app.request('/api/me')).body.grants[0].id;
  assert.equal((await app.request('/api/claim', {mode: 'test', grantIds: [grantId]})).status, 503);
  assert.equal((await app.request('/api/me')).body.grants.length, 1);
});

test('corrupt or legacy unmarked store fails startup instead of resetting purchases', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckwars-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filename = path.join(dir, 'payments.test.json');
  fs.writeFileSync(filename, '{broken');
  assert.throws(() => createPaymentServer({env: {DUCK_WARS_TEST_STORE_FILE: filename}}));
  fs.writeFileSync(filename, JSON.stringify({players: {}, fulfilledSessions: {}, thanksgiving: {sold: 0}}));
  assert.throws(() => createPaymentServer({env: {DUCK_WARS_TEST_STORE_FILE: filename}}), /unmarked test payment store/);
});

test('sold-out limited item is never granted beyond its cap', async t => {
  const app = await setup(t);
  const state = app.snapshot(); state.thanksgiving.sold = 500;
  fs.writeFileSync(app.env.DUCK_WARS_TEST_STORE_FILE, JSON.stringify(state));
  const full = createPaymentServer({env: app.env});
  await new Promise(resolve => full.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => full.server.close(resolve)));
  const payload = JSON.stringify(event('thanksgiving'));
  const signature = Stripe.webhooks.generateTestHeaderString({payload, secret: SIGNING_SECRET});
  const response = await fetch('http://127.0.0.1:' + full.server.address().port + '/api/stripe/webhook', {
    method: 'POST', headers: {'Stripe-Signature': signature}, body: payload});
  assert.equal(response.status, 400);
  assert.deepEqual(full.snapshot().players, {});
  assert.equal(full.snapshot().thanksgiving.sold, 500);
});
