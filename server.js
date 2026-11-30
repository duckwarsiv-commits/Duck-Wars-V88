'use strict';

// Sandbox-only Payment Links adapter. Browser IDs are NOT authenticated accounts.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const Stripe = require('stripe');

const CATALOG = Object.freeze({
  starter: {name: 'Starter Coins', cents: 99, consumable: true, coins: 500},
  small: {name: 'Small Pouch', cents: 199, consumable: true, coins: 1200},
  medium: {name: 'Medium Chest', cents: 499, consumable: true, coins: 3500},
  large: {name: 'Large Vault', cents: 999, consumable: true, coins: 8000},
  mega: {name: 'Mega Treasure', cents: 1999, consumable: true, coins: 18000},
  ultimate: {name: 'Dragon Hoard', cents: 3999, consumable: true, coins: 50000},
  dragon: {name: 'Dragon Bundle', cents: 299},
  ice: {name: 'Ice Dragon Pack', cents: 399},
  thanksgiving: {name: 'Thanksgiving Duck', cents: 7000, limited: 500},
  vip: {name: 'VIP Duck', cents: 499},
  doublecoins: {name: '2x Coins Pass', cents: 599},
  speedpass: {name: 'Speed Boost Pass', cents: 399},
  autofire: {name: 'Auto Fire Pass', cents: 400},
  ambot: {name: 'Aimbot Pass', cents: 99},
  goldpass: {name: 'Gold Duck Pass', cents: 700}
});

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const TEST_ENVELOPE = Object.freeze({mode: 'test', livemode: false, testOnly: true, testMode: true});

function cleanPlayerId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id) ? id : '';
}

function readConfig(env) {
  let supplied;
  try { supplied = JSON.parse(env.PAYMENT_LINKS_JSON || '{}'); }
  catch { throw new Error('PAYMENT_LINKS_JSON must be valid JSON. Test checkout remains disabled.'); }
  if (!record(supplied)) throw new Error('PAYMENT_LINKS_JSON must be an object.');
  const links = Object.create(null);
  const ids = new Set();
  for (const [item, link] of Object.entries(supplied)) {
    if (!own(CATALOG, item) || !record(link) || !/^plink_[A-Za-z0-9]+$/.test(link.id || '')) {
      throw new Error('Each configured test Payment Link needs a known SKU and a valid plink_ ID.');
    }
    let url;
    try { url = new URL(link.url); } catch { throw new Error('Invalid test Payment Link URL.'); }
    if (url.origin !== 'https://buy.stripe.com' || url.username || url.password ||
        !/^\/test_[A-Za-z0-9]+$/.test(url.pathname) || url.search || url.hash) {
      throw new Error('Only plain https://buy.stripe.com/test_... Payment Links are allowed.');
    }
    if (ids.has(link.id)) throw new Error('A Payment Link ID cannot belong to multiple SKUs.');
    ids.add(link.id);
    links[item] = Object.freeze({id: link.id, url: url.href});
  }
  const storeFile = path.resolve(env.DUCK_WARS_TEST_STORE_FILE || path.join(__dirname, 'data', 'payments.test.json'));
  if (!/(^|[._-])test([._-]|$)/i.test(path.basename(storeFile))) {
    throw new Error('DUCK_WARS_TEST_STORE_FILE must have a separate filename containing test.');
  }
  const webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (webhookSecret && !/^whsec_[A-Za-z0-9]+$/.test(webhookSecret)) {
    throw new Error('STRIPE_WEBHOOK_SECRET must be the test endpoint signing secret.');
  }
  return Object.freeze({
    links: Object.freeze(links), storeFile, webhookSecret,
    enabled: env.DUCK_WARS_ENABLE_TEST_PAYMENTS === 'true'
  });
}

function emptyStore() {
  return {schemaVersion: 1, mode: 'test', players: {}, fulfilledSessions: {}, thanksgiving: {sold: 0}};
}

function validateStore(value) {
  if (!record(value) || value.schemaVersion !== 1 || value.mode !== 'test' ||
      !record(value.players) || !record(value.fulfilledSessions) || !record(value.thanksgiving) ||
      !integer(value.thanksgiving.sold) || value.thanksgiving.sold > 500) {
    throw new Error('Invalid or unmarked test payment store. Restore a verified test backup; do not reset it.');
  }
  for (const [id, player] of Object.entries(value.players)) {
    if (cleanPlayerId(id) !== id || !record(player) || !Array.isArray(player.entitlements) ||
        !Array.isArray(player.grants) || !Array.isArray(player.purchases) ||
        player.entitlements.some(item => !own(CATALOG, item) || CATALOG[item].consumable) ||
        player.grants.some(grant => !record(grant) || typeof grant.id !== 'string' ||
          grant.type !== 'coins' || !integer(grant.amount) || typeof grant.claimed !== 'boolean')) {
      throw new Error('Invalid player record in test payment store.');
    }
  }
  for (const [id, fulfillment] of Object.entries(value.fulfilledSessions)) {
    if (!/^cs_test_[A-Za-z0-9]+$/.test(id) || !record(fulfillment) ||
        !cleanPlayerId(fulfillment.playerId) || !own(CATALOG, fulfillment.item)) {
      throw new Error('Invalid fulfillment record in test payment store.');
    }
  }
  return value;
}

function validateSession(session, links) {
  if (!record(session) || session.object !== 'checkout.session' || session.mode !== 'payment' ||
      session.livemode !== false || !/^cs_test_[A-Za-z0-9]+$/.test(session.id || '')) {
    throw new Error('Only genuine test Checkout Sessions are accepted.');
  }
  const linkId = typeof session.payment_link === 'string' ? session.payment_link : session.payment_link?.id;
  const item = Object.keys(links).find(key => links[key].id === linkId);
  if (!item) throw new Error('Checkout Session does not belong to a configured test Payment Link.');
  if (session.metadata?.item && session.metadata.item !== item) {
    throw new Error('Checkout Session SKU does not match its configured Payment Link.');
  }
  const playerId = cleanPlayerId(session.client_reference_id);
  if (!playerId || (session.metadata?.playerId && session.metadata.playerId !== playerId)) {
    throw new Error('Checkout Session player reference is missing or inconsistent.');
  }
  const sku = CATALOG[item];
  const details = session.total_details;
  if (session.currency !== 'usd' || session.amount_subtotal !== sku.cents || !record(details) ||
      details.amount_discount !== 0 || details.amount_shipping !== 0 || !integer(details.amount_tax) ||
      !integer(session.amount_total) || session.amount_total !== sku.cents + details.amount_tax) {
    throw new Error('Checkout Session price, currency, quantity, discount, shipping, or tax total is unexpected.');
  }
  return {item, playerId, sku};
}

function createPaymentServer({env = process.env, fileSystem = fs, now = Date.now} = {}) {
  const config = readConfig(env);
  let store;
  try { store = validateStore(JSON.parse(fileSystem.readFileSync(config.storeFile, 'utf8'))); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    store = emptyStore();
  }
  let writeSequence = 0;
  function commit(next) {
    const temporary = config.storeFile + '.' + process.pid + '.' + (++writeSequence) + '.tmp';
    try {
      fileSystem.mkdirSync(path.dirname(config.storeFile), {recursive: true});
      fileSystem.writeFileSync(temporary, JSON.stringify(next, null, 2), {encoding: 'utf8', mode: 0o600});
      fileSystem.renameSync(temporary, config.storeFile);
    } catch (error) {
      try { fileSystem.unlinkSync(temporary); } catch {}
      const failure = new Error('Test payment storage unavailable; retry after storage is restored.');
      failure.storageFailure = true;
      throw failure;
    }
    // Only publish the new in-memory state AFTER a successful atomic file replacement.
    store = next;
  }
  function playerFrom(state, id, create = false) {
    if (!own(state.players, id)) {
      const empty = {entitlements: [], grants: [], purchases: []};
      if (!create) return empty;
      state.players[id] = empty;
    }
    return state.players[id];
  }
  function remaining() { return 500 - store.thanksgiving.sold; }
  function readiness() {
    const configured = Boolean(config.webhookSecret) && Object.keys(config.links).length > 0;
    return {
      ...TEST_ENVELOPE, configured, checkoutEnabled: config.enabled && configured,
      paymentsConfigured: config.enabled && configured,
      availableItems: Object.keys(config.links), identity: 'browser-id-test-only'
    };
  }
  function fulfill(session) {
    const {item, playerId, sku} = validateSession(session, config.links);
    if (session.payment_status !== 'paid') return {fulfilled: false, pending: true};
    if (own(store.fulfilledSessions, session.id)) return {fulfilled: false, duplicate: true};
    const next = structuredClone(store);
    const player = playerFrom(next, playerId, true);
    const alreadyOwned = !sku.consumable && player.entitlements.includes(item);
    if (item === 'thanksgiving' && !alreadyOwned && remaining() <= 0) {
      throw new Error('Test limited inventory is exhausted; review this paid test order.');
    }
    if (sku.consumable) {
      player.grants.push({id: session.id + ':' + item, type: 'coins', amount: sku.coins, item, claimed: false, createdAt: now()});
    } else if (!alreadyOwned) {
      player.entitlements.push(item);
    }
    player.purchases.push({sessionId: session.id, item, amountTotal: session.amount_total,
      amountSubtotal: session.amount_subtotal, currency: session.currency, paidAt: now(), alreadyOwned});
    next.fulfilledSessions[session.id] = {playerId, item, at: now()};
    if (item === 'thanksgiving' && !alreadyOwned) next.thanksgiving.sold += 1;
    commit(next);
    return {fulfilled: true, alreadyOwned};
  }
  function json(res, code, payload) {
    const body = JSON.stringify({...payload, ...TEST_ENVELOPE});
    res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-Duck-Player, Stripe-Signature',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'});
    res.end(body);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      req.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { reject(new Error('Request body is too large.')); req.destroy(); }
        else chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  function playerIdFrom(req, url, body) {
    return cleanPlayerId(req.headers['x-duck-player'] || body?.playerId || url.searchParams.get('playerId'));
  }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, {'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Duck-Player, Stripe-Signature',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'}); return res.end(); }
      const url = new URL(req.url || '/', 'http://localhost');
      if (req.method === 'GET' && ['/', '/health', '/api/config'].includes(url.pathname)) {
        return json(res, 200, {service: 'Duck Wars V95 test payments', ok: true, ...readiness()});
      }
      if (req.method === 'GET' && url.pathname === '/api/store') {
        return json(res, 200, {...readiness(), thanksgivingRemaining: remaining(),
          items: Object.fromEntries(Object.entries(CATALOG).map(([id, item]) => [id, {
            name: item.name, cents: item.cents, consumable: Boolean(item.consumable),
            available: readiness().checkoutEnabled && own(config.links, id)}]))});
      }
      if (req.method === 'GET' && url.pathname === '/api/me') {
        const playerId = playerIdFrom(req, url);
        if (!playerId) return json(res, 400, {error: 'Missing or invalid test player ID.'});
        const player = playerFrom(store, playerId);
        return json(res, 200, {...readiness(), playerId, entitlements: player.entitlements,
          grants: player.grants.filter(grant => !grant.claimed), thanksgivingRemaining: remaining()});
      }
      if (req.method === 'POST' && url.pathname === '/api/stripe/webhook') {
        if (!config.webhookSecret) return json(res, 503, {error: 'Test webhook is not configured.'});
        const raw = await readBody(req);
        let event;
        try { event = Stripe.webhooks.constructEvent(raw, req.headers['stripe-signature'], config.webhookSecret); }
        catch { return json(res, 400, {error: 'Webhook signature verification failed.'}); }
        if (event.livemode !== false) return json(res, 400, {error: 'Live or unknown-mode events are rejected.'});
        if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
          return json(res, 200, {received: true, ...fulfill(event.data.object)});
        }
        return json(res, 200, {received: true, ignored: true});
      }
      if (req.method === 'POST' && ['/api/claim', '/api/checkout'].includes(url.pathname)) {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!record(body) || body.mode !== 'test') return json(res, 400, {error: 'Explicit mode: test is required.'});
        const playerId = playerIdFrom(req, url, body);
        if (!playerId) return json(res, 400, {error: 'Missing or invalid test player ID.'});
        if (url.pathname === '/api/claim') {
          if (!Array.isArray(body.grantIds) || body.grantIds.length > 100 || body.grantIds.some(id => typeof id !== 'string')) {
            return json(res, 400, {error: 'grantIds must contain at most 100 strings.'});
          }
          const ids = new Set(body.grantIds);
          const next = structuredClone(store);
          const player = playerFrom(next, playerId);
          let changed = false;
          for (const grant of player.grants) {
            if (ids.has(grant.id) && !grant.claimed) { grant.claimed = true; changed = true; }
          }
          if (changed) commit(next);
          return json(res, 200, {ok: true, playerId});
        }
        if (!readiness().checkoutEnabled) return json(res, 503, {error: 'Test checkout is disabled or not configured.'});
        const item = body.item;
        if (typeof item !== 'string' || !own(CATALOG, item)) return json(res, 400, {error: 'Unknown store item.'});
        if (!own(config.links, item)) return json(res, 503, {error: 'This test item has no configured Payment Link.'});
        const sku = CATALOG[item];
        if (!sku.consumable && playerFrom(store, playerId).entitlements.includes(item)) {
          return json(res, 409, {error: 'You already own this test item.'});
        }
        if (item === 'thanksgiving' && remaining() <= 0) return json(res, 409, {error: 'Test item is sold out.'});
        const checkout = new URL(config.links[item].url);
        checkout.searchParams.set('client_reference_id', playerId);
        return json(res, 200, {checkoutKind: 'payment_link', paymentLinkId: config.links[item].id, url: checkout.href});
      }
      return json(res, 404, {error: 'Not found.'});
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (error.storageFailure) return json(res, 503, {error: error.message});
      return json(res, 400, {error: error instanceof SyntaxError ? 'Invalid JSON payload.' : error.message});
    }
  });
  return {server, config, readiness, snapshot: () => structuredClone(store)};
}

if (require.main === module) {
  const app = createPaymentServer();
  const port = Number(process.env.PORT || 10000);
  app.server.listen(port, '0.0.0.0', () => {
    console.log('Duck Wars V95 TEST-ONLY Payments API listening on ' + port);
    console.log('Test checkout enabled: ' + app.readiness().checkoutEnabled);
  });
}

module.exports = {CATALOG, cleanPlayerId, readConfig, validateSession, createPaymentServer};
