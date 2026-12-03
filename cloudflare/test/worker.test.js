import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker, { drainOutbox, processOneUpdate } from '../src/worker.js';
import { acceptPrices, trackedGoods, pollPrices, readPrices } from '../src/sync.js';
import { parsePrice, parseStock } from '../scripts/refresh_prices.mjs';
import { getPrices, resolveProductCode } from '../src/momo-api.js';
import { fetchProduct, parseLink } from '../src/momo.js';

function setup(t) {
  const db = new DatabaseSync(':memory:');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  t.after(() => db.close());
  const prepare = (sql, values = []) => ({
    bind(...args) { return prepare(sql, args); },
    async first() { return db.prepare(sql).get(...values) || null; },
    async all() { return { results: db.prepare(sql).all(...values) }; },
    async run() { return db.prepare(sql).run(...values); },
  });
  const env = {
    DB: {
      prepare,
      async batch(writes) {
        db.exec('BEGIN');
        try {
          const results = [];
          for (const write of writes) results.push(await write.run());
          db.exec('COMMIT');
          return results;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    },
    BOT_TOKEN: 'fake', WEBHOOK_SECRET: 'local-secret', SYNC_SECRET: 'sync-secret',
  };
  return { db, env };
}

function seed(db) {
  db.exec(`INSERT INTO "user"(id, chat_id) VALUES ('10','10'), ('20','20');
    INSERT INTO good_info(id, name, price, stock_state) VALUES ('123', '商品', 1000, 0);
    INSERT INTO user_sub_good(id, user_id, good_id, price) VALUES ('sub-10','10','123',1000),('sub-20','20','123',800);`);
}

function incoming(db, id, text, userId = 10, extra = {}) {
  const update = { update_id: id, message: { from: { id: userId }, chat: { id: userId, type: 'private' }, text }, ...extra };
  db.prepare('INSERT OR IGNORE INTO telegram_update(id,payload,created_at) VALUES (?,?,?)').run(id, JSON.stringify(update), Math.floor(Date.now() / 1000));
  return update;
}

function click(db, id, data, userId = 10) {
  incoming(db, id, '', userId, { message: undefined, callback_query: { id: `c${id}`, from: { id: userId }, data,
    message: { message_id: 88, chat: { id: userId, type: 'private' } } } });
}

test('compact /my sends only one page and buttons edit that message without fetching prices', async t => {
  const { db, env } = setup(t); seed(db);
  for (let i = 200; i < 206; i++) {
    db.prepare('INSERT INTO good_info(id,name,price,stock_state) VALUES (?,?,100,1)').run(String(i), `商品${i}`);
    db.prepare('INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES (?,?,?,100)').run(`s${i}`, '10', String(i));
  }
  const noFetch = () => { throw new Error('list navigation must not fetch momo'); };
  incoming(db, 1, '/my'); await processOneUpdate(env, noFetch);
  const first = JSON.parse(db.prepare('SELECT payload FROM outbox').get().payload);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 1);
  assert.equal(first.parse_mode, 'HTML');
  assert.match(first.text, /7 件 · 第 1\/2 頁/);
  click(db, 2, 'page:1'); await processOneUpdate(env, noFetch);
  const edits = [];
  await drainOutbox(env, async (url, options) => {
    edits.push({ method: url.split('/').at(-1), payload: JSON.parse(options.body) });
    return Response.json({ ok: true });
  });
  assert.equal(edits[0].method, 'sendMessage');
  assert.equal(edits[1].method, 'editMessageText');
  assert.equal(edits[1].payload.message_id, 88);
  assert.equal(edits[1].payload.chat_id, '10');
  assert.match(edits[1].payload.text, /第 2\/2 頁/);
  assert.equal(edits[1].payload.edit_message_id, undefined);
});

test('detail and live buttons enforce subscription ownership and never overwrite tracked prices', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec("UPDATE user_sub_good SET state=0 WHERE user_id='20'");
  let calls = 0;
  const fetchGood = async id => { calls++; assert.equal(id, '123'); return { id, name: '<b>新名</b>', price: 750, stock_state: 1 }; };
  click(db, 1, 'detail:123:0'); await processOneUpdate(env, fetchGood);
  assert.equal(calls, 0);
  click(db, 2, 'refresh:123:0'); await processOneUpdate(env, fetchGood);
  assert.equal(calls, 1);
  const live = JSON.parse(db.prepare("SELECT payload FROM outbox WHERE id='update:2:reply'").get().payload);
  assert.match(live.text, /&lt;b&gt;新名&lt;\/b&gt;[\s\S]*\$750[\s\S]*即時查價：/);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 1000);
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE id='sub-10'").get().price, 1000);
  for (const [id, action] of [[3, 'detail'], [4, 'refresh']]) {
    click(db, id, `${action}:123:0`, 20); await processOneUpdate(env, fetchGood);
    const denied = JSON.parse(db.prepare('SELECT payload FROM outbox WHERE id=?').get(`update:${id}:reply`).payload);
    assert.equal(denied.text, '這件商品已不在你的追蹤清單。');
  }
  assert.equal(calls, 1);
});

test('live price failure remains plain text and keeps navigation available', async t => {
  const { db, env } = setup(t); seed(db);
  click(db, 1, 'refresh:123:1');
  await processOneUpdate(env, async () => { throw new Error('momo <暫時無法讀取>'); });
  const payload = JSON.parse(db.prepare('SELECT payload FROM outbox').get().payload);
  assert.equal(payload.parse_mode, undefined);
  assert.equal(payload.text, 'momo <暫時無法讀取>');
  assert.equal(payload.reply_markup.inline_keyboard[0][0].callback_data, 'detail:123:1');
});

test('detail removal expires notifications for only its owner and handles stale buttons', async t => {
  const { db, env } = setup(t); seed(db);
  await acceptPrices(priceRequest([fresh()]), env);
  click(db, 1, 'remove:123:2'); await processOneUpdate(env);
  assert.equal(db.prepare("SELECT state FROM user_sub_good WHERE id='sub-10'").get().state, 0);
  assert.equal(db.prepare("SELECT state FROM user_sub_good WHERE id='sub-20'").get().state, 1);
  assert.equal(db.prepare("SELECT sent_at FROM outbox WHERE subscription_id='sub-10'").get().sent_at, -1);
  click(db, 2, 'page:2'); await processOneUpdate(env);
  const empty = JSON.parse(db.prepare("SELECT payload FROM outbox WHERE id='update:2:reply'").get().payload);
  assert.equal(empty.text, '目前沒有追蹤商品。');
  assert.deepEqual(empty.reply_markup.inline_keyboard, []);
});

test('only exact momo hosts are accepted, including on each redirect', async () => {
  for (const url of ['http://momo.dm/a', 'https://momo.dm.evil.test/a', 'https://evil.test/?x=https://momo.dm/a', 'https://x:m@momo.dm/a', 'https://momo.dm:8443/a']) {
    assert.throws(() => parseLink(url));
  }
  let calls = 0;
  await assert.rejects(fetchProduct('https://momo.dm/a', async () => {
    calls++;
    return new Response('', { status: 302, headers: { location: 'https://127.0.0.1/private' } });
  }), /只接受/);
  assert.equal(calls, 1);
});

test('duplicate Telegram updates produce one durable response', async t => {
  const { db, env } = setup(t);
  incoming(db, 1, '/start'); incoming(db, 1, '/start');
  await processOneUpdate(env); await processOneUpdate(env);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(db.prepare('SELECT status FROM telegram_update').get().status, 'done');
});

test('direct product links work without /add and keep other subscribers baseline unchanged', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, 'https://m.momoshop.com.tw/goods.momo?i_code=123');
  await processOneUpdate(env, async () => ({ id: '123', name: '商品', price: 950, stock_state: 1 }));
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE user_id = '10'").get().price, 950);
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE user_id = '20'").get().price, 800);
  // Scheduled price checks still see the previous global price and can alert other users.
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 1000);
});

test('the 20 item limit is enforced in SQL; existing subscriptions can be refreshed', async t => {
  const { db, env } = setup(t); seed(db);
  for (let i = 1; i <= 19; i++) {
    db.prepare('INSERT INTO good_info(id,name,price,stock_state) VALUES (?,?,100,1)').run(String(i), '商品');
    db.prepare('INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES (?,?,?,100)').run(`s${i}`, '10', String(i));
  }
  incoming(db, 1, '/add https://m.momoshop.com.tw/goods.momo?i_code=999');
  await processOneUpdate(env, async () => ({ id: '999', name: '新商品', price: 50, stock_state: 1 }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_sub_good WHERE user_id='10' AND state=1").get().n, 20);
  assert.match(db.prepare('SELECT payload FROM outbox').get().payload, /最多/);
  incoming(db, 2, '/add https://m.momoshop.com.tw/goods.momo?i_code=123');
  await processOneUpdate(env, async () => ({ id: '123', name: '商品', price: 700, stock_state: 1 }));
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE user_id='10' AND good_id='123'").get().price, 700);
});

test('a deletion callback changes only the requesting user subscription', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '', 10, { message: undefined, callback_query: { id: 'c', from: { id: 10 }, data: 'clear:123', message: { chat: { id: 10, type: 'private' } } } });
  await processOneUpdate(env);
  assert.equal(db.prepare("SELECT state FROM user_sub_good WHERE user_id='10'").get().state, 0);
  assert.equal(db.prepare("SELECT state FROM user_sub_good WHERE user_id='20'").get().state, 1);
});

test('group messages cannot expose a private tracking list', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/my', 10, { message: { from: { id: 10 }, chat: { id: -100, type: 'group' }, text: '/my' } });
  await processOneUpdate(env);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
});

test('Telegram 429 retries the same notification; successful delivery is recorded', async t => {
  const { db, env } = setup(t);
  incoming(db, 1, '/start'); await processOneUpdate(env);
  await drainOutbox(env, async () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 120 } }), 1);
  let item = db.prepare('SELECT * FROM outbox').get();
  assert.equal(item.sent_at, null);
  assert.ok(item.next_attempt >= Math.floor(Date.now() / 1000) + 119);
  db.exec('UPDATE outbox SET next_attempt = 0');
  await drainOutbox(env, async () => Response.json({ ok: true, result: {} }), 1);
  item = db.prepare('SELECT * FROM outbox').get();
  assert.ok(item.sent_at > 0);
  assert.equal(item.attempts, 2);
});

test('Telegram 403 disables the blocked user and their subscriptions', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/start'); await processOneUpdate(env);
  await drainOutbox(env, async () => Response.json({ ok: false, error_code: 403 }), 1);
  assert.equal(db.prepare('SELECT state FROM "user" WHERE id=?').get('10').state, 0);
  assert.equal(db.prepare('SELECT state FROM user_sub_good WHERE user_id=?').get('10').state, 0);
  assert.equal(db.prepare('SELECT state FROM "user" WHERE id=?').get('20').state, 1);
});

test('webhook validates its secret and malformed bodies before durable storage', async t => {
  const { db, env } = setup(t);
  const url = 'https://worker.example/webhook';
  assert.equal((await worker.fetch(new Request(url, { method: 'POST', body: '{}' }), env, {})).status, 401);
  for (const body of ['{', '{}', 'null', '{"update_id":"1"}']) {
    assert.equal((await worker.fetch(new Request(url, { method: 'POST', body, headers: { 'X-Telegram-Bot-Api-Secret-Token': 'local-secret' } }), env, {})).status, 400);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_update').get().n, 0);
});

test('webhook persists before ACK; health tests D1 and reports backlogs', async t => {
  const { db, env } = setup(t);
  let background;
  const response = await worker.fetch(new Request('https://worker.example/webhook', {
    method: 'POST', body: JSON.stringify({ update_id: 1 }),
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'local-secret' },
  }), env, { waitUntil(promise) { background = promise; } });
  assert.equal(response.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_update').get().n, 1);
  await background;
  const health = await worker.fetch(new Request('https://worker.example/health'), env, {});
  assert.equal((await health.json()).status, 'ok');
  assert.equal((await worker.fetch(new Request('https://worker.example/health'), { DB: { prepare() { throw new Error('offline'); } } }, {})).status, 503);
});

const priceRequest = (goods, run = '123') => new Request('https://local.test/internal/prices', {
  method: 'POST', headers: { Authorization: 'Bearer sync-secret' }, body: JSON.stringify({ run_id: run, goods }),
});
const fresh = (overrides = {}) => ({ id: '123', name: '新商品', price: 900, stock_state: 1,
  observed_at: Math.floor(Date.now() / 1000), ...overrides });

test('sync commits price and subscriber-specific alerts atomically and rejects stale or duplicate deliveries', async t => {
  const { db, env } = setup(t); seed(db);
  await acceptPrices(priceRequest([fresh()]), env);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 900);
  const alerts = db.prepare('SELECT * FROM outbox ORDER BY user_id').all();
  assert.equal(alerts.length, 2);
  assert.match(JSON.parse(alerts[0].payload).text, /低於加入追蹤時的 1000/);
  assert.doesNotMatch(JSON.parse(alerts[1].payload).text, /低於/);
  assert.match(JSON.parse(alerts[1].payload).text, /已經可購買/);
  const version = db.prepare('SELECT version FROM good_info').get().version;
  const saved = db.prepare('SELECT last_success FROM good_info').get().last_success;
  await acceptPrices(priceRequest([fresh({ observed_at: saved })]), env);
  assert.equal(db.prepare('SELECT version FROM good_info').get().version, version);
  await acceptPrices(priceRequest([fresh({ price: 1, observed_at: fresh().observed_at - 5 })], '124'), env);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 900);
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE user_id='10'").get().price, 1000);
});

test('failed sync and invalid values preserve old prices; notification failure rolls back all changes', async t => {
  const { db, env } = setup(t); seed(db);
  await acceptPrices(priceRequest([{ id: '123', error: 'HTTP 403', observed_at: fresh().observed_at - 1 }]), env);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 1000);
  assert.equal(db.prepare('SELECT last_error FROM good_info').get().last_error, 'HTTP 403');
  assert.equal((await acceptPrices(priceRequest([fresh({ price: 0 })]), env)).status, 400);
  db.exec(`CREATE TRIGGER reject_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'failure'); END;`);
  await assert.rejects(acceptPrices(priceRequest([fresh()]), env), /failure/);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 1000);
});

test('tracked goods paginate and exclude blocked or inactive subscriptions from sync and alerts', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec(`UPDATE "user" SET state=0 WHERE id='10'; UPDATE user_sub_good SET state=0 WHERE user_id='20';`);
  assert.deepEqual((await (await trackedGoods(new Request('https://local.test/'), env)).json()).goods, []);
  await acceptPrices(priceRequest([fresh()]), env);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
  db.exec(`UPDATE "user" SET state=1 WHERE id='10';`);
  for (let i = 1000; i < 1200; i++) {
    db.prepare('INSERT INTO good_info(id,name,price,stock_state) VALUES (?, ?, 1, 1)').run(String(i), '商品');
    db.prepare('INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES (?, ?, ?, 1)').run(String(i), '10', String(i));
  }
  const page = await (await trackedGoods(new Request('https://local.test/'), env)).json();
  assert.equal(page.goods.length, 200);
  const next = await (await trackedGoods(new Request(`https://local.test/?cursor=${page.next_cursor}`), env)).json();
  assert.equal(next.goods.length, 1);
  assert.equal(next.next_cursor, null);
});

test('internal routes reject unauthorized and malformed uploads', async t => {
  const { env } = setup(t);
  const noAuth = await worker.fetch(new Request('https://local.test/internal/tracked-goods'), env, {});
  assert.equal(noAuth.status, 401);
  for (const body of ['null', '{}', '{', JSON.stringify({ run_id: '1', goods: Array(21).fill(fresh()) })]) {
    const r = await worker.fetch(new Request('https://local.test/internal/prices', { method: 'POST',
      headers: { Authorization: 'Bearer sync-secret' }, body }), env, {});
    assert.equal(r.status, 400);
  }
});

test('command replies are delivered before queued price alerts', async t => {
  const { db, env } = setup(t); seed(db);
  await acceptPrices(priceRequest([fresh()]), env);
  incoming(db, 1, '/start'); await processOneUpdate(env);
  const sent = [];
  await drainOutbox(env, async (_url, options) => {
    sent.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: {} });
  }, 1);
  assert.match(sent[0], /\/my 顯示追蹤清單/);
});

test('runner parsers reject absent or ambiguous product data', () => {
  assert.equal(parsePrice('123', { goodsName: '商品', goodsPriceModel: { basePrice: { price: '1,111' } } }).price, 1111);
  for (const data of [null, { goodsName: '商品' }, { goodsName: '商品', goodsPriceModel: { basePrice: { price: '0' } } }]) {
    assert.throws(() => parsePrice('123', data));
  }
  assert.equal(parseStock({ goodsStock: '0' }), 0);
  assert.equal(parseStock({ goodsStock: '1' }), 1);
  assert.throws(() => parseStock({}));
});

test('cloud poll updates due goods once and waits four hours before repeating', async t => {
  const { db, env } = setup(t); seed(db);
  let calls = 0;
  const source = async (_url, options) => {
    calls++; assert.equal(options.headers['User-Agent'], 'price-tracker-bot/1.0');
    return Response.json(String(_url).endsWith('getInstantGoodsStatus')
      ? { success: true, rtnGoods: { '123': { goodsName: '商品', goodsPriceModel: { basePrice: { price: '900' } } } } }
      : { success: true, rtnGoodsData: { goodsStock: '1' } });
  };
  await pollPrices(env, source); await pollPrices(env, source);
  assert.equal(calls, 2);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 900);
  assert.ok(db.prepare('SELECT next_check FROM good_info').get().next_check >= Date.now() / 1000 + 14390);
});

test('unavailable goods retain history and user lists, with daily retries', async t => {
  const { db, env } = setup(t); seed(db);
  await acceptPrices(priceRequest([{ id: '123', unavailable: true, observed_at: Math.floor(Date.now() / 1000) }]), env);
  const row = db.prepare('SELECT * FROM good_info').get();
  assert.equal(row.price, 1000); assert.equal(row.last_error, 'product_unavailable');
  assert.ok(row.next_check > Date.now() / 1000 + 86390);
  incoming(db, 1, '/my'); await processOneUpdate(env);
  assert.match(db.prepare('SELECT payload FROM outbox').get().payload, /查無商品/);
});

test('source failures preserve prices and malformed source results are rejected', async t => {
  const { db, env } = setup(t); seed(db);
  await pollPrices(env, async () => new Response('blocked', { status: 403 }));
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 1000);
  assert.match(db.prepare('SELECT last_error FROM good_info').get().last_error, /403/);
  const bad = await readPrices(['123'], env, async () => Response.json({ goods: [{ id: '999' }] }));
  assert.ok(bad[0].error);
});

test('instant price query displays live data without changing subscriptions or baselines', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/price https://www.momoshop.com.tw/product/123');
  await processOneUpdate(env, async () => ({ id: '123', name: '即時商品', price: 950, stock_state: 1 }));
  assert.match(db.prepare('SELECT payload FROM outbox').get().payload, /即時價格：950/);
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE user_id='10'").get().price, 1000);
  assert.equal(db.prepare('SELECT price FROM good_info').get().price, 1000);
});


test('one batch request rechecks 100 known unavailable products and detects their return', async () => {
  const goods = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), product_id: String(i + 1), unavailable: true }));
  let calls = 0;
  const fetcher = async url => {
    calls++;
    assert.match(String(url), /getInstantGoodsStatus$/);
    return Response.json({ success: true, rtnGoods: Object.fromEntries(goods.map(g => [g.id,
      { goodsName: '', goodsPriceModel: { basePrice: { price: '0' } } }])) });
  };
  const result = await getPrices(goods, fetcher);
  assert.equal(calls, 1);
  assert.equal(result.filter(g => g.unavailable).length, 100);
  const returned = await getPrices([goods[0]], async url => String(url).endsWith('getInstantGoodsStatus') ?
    Response.json({ success: true, rtnGoods: { '1': { goodsName: '回架商品', goodsPriceModel: { basePrice: { price: '100' } } } } }) :
    Response.json({ success: true, rtnGoodsData: { goodsStock: '1' } }));
  assert.equal(returned[0].price, 100);
  assert.equal(returned[0].stock_state, 1);
  const failed = await getPrices(goods, async () => new Response('', { status: 403 }));
  assert.equal(failed.filter(g => g.error && !g.unavailable).length, 100);
});

test('verified replacement codes keep the original subscription key and deduplicate stock calls', async t => {
  const html = '<script type="application/ld+json">' + JSON.stringify({ '@graph': [{ '@type': 'ProductGroup',
    sku: '999', hasVariant: [{ offers: { url: 'https://www.momoshop.com.tw/product/123' } }] }] }) + '</script>';
  assert.equal(resolveProductCode('123', html), '999');
  assert.throws(() => resolveProductCode('456', html), /missing verified/);
  assert.throws(() => resolveProductCode('123', html.replace('www.momoshop.com.tw', 'evil.test')), /missing verified/);
  let calls = 0;
  const source = await getPrices([{ id: '123', product_id: '999' }, { id: '999', product_id: '999' }], async url => {
    calls++;
    return String(url).endsWith('getInstantGoodsStatus') ? Response.json({ success: true, rtnGoods: {
      '999': { goodsName: '商品', goodsPriceModel: { basePrice: { price: '900' } } },
    } }) : Response.json({ success: true, rtnGoodsData: { goodsStock: '1' } });
  });
  assert.equal(calls, 2);
  const { db, env } = setup(t); seed(db);
  await acceptPrices(new Request('https://test', { method: 'POST', body: JSON.stringify({ run_id: '5', goods: [source[0]] }) }), env);
  assert.equal(db.prepare("SELECT source_id FROM good_info WHERE id='123'").get().source_id, '999');
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE id='sub-10'").get().price, 1000);
  const page = await (await trackedGoods(new Request('https://test'), env)).json();
  assert.equal(page.goods[0].product_id, '999');
});

test('twenty price updates use two SQL statements and only due or failed goods are selected for manual refresh', async t => {
  const { db, env } = setup(t); seed(db);
  const timestamp = Math.floor(Date.now() / 1000);
  const goods = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1000), name: '商品', price: 900, stock_state: 1, observed_at: timestamp }));
  for (const g of goods) db.prepare('INSERT INTO good_info(id,name,price,stock_state) VALUES (?,?,1000,1)').run(g.id, g.name);
  const response = await acceptPrices(new Request('https://test', { method: 'POST', body: JSON.stringify({ run_id: '6', goods }) }), env);
  assert.equal((await response.json()).sql_statements, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM good_info WHERE price=900').get().n, 20);
  db.exec("UPDATE good_info SET next_check=unixepoch()+3600, last_error='HTTP 503' WHERE id='123'");
  assert.equal((await (await trackedGoods(new Request('https://test/?due=1'), env)).json()).goods.length, 0);
  assert.equal((await (await trackedGoods(new Request('https://test/?errors=1'), env)).json()).goods[0].id, '123');
});


test('native scheduled polling bounds each invocation to ten due products', async t => {
  const { db, env } = setup(t); seed(db);
  for (let i = 1; i < 20; i++) {
    db.prepare('INSERT INTO good_info(id,name,price,stock_state) VALUES (?, ?,1000,1)').run(String(i), '商品');
    db.prepare('INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES (?, ?, ?,1000)').run(`budget-${i}`, '10', String(i));
  }
  let requested = [];
  await pollPrices(env, async (url, options) => {
    if (String(url).endsWith('getInstantGoodsStatus')) {
      requested = JSON.parse(options.body).goodsCodes;
      return Response.json({ success: true, rtnGoods: Object.fromEntries(requested.map(id => [id,
        { goodsName: '商品', goodsPriceModel: { basePrice: { price: '1000' } } }])) });
    }
    return Response.json({ success: true, rtnGoodsData: { goodsStock: '1' } });
  });
  assert.equal(requested.length, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM good_info WHERE last_success IS NOT NULL').get().n, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM good_info WHERE next_check=0').get().n, 10);
});


test('observations stay monotonic across success, unavailable and errors', async t => {
  const { db, env } = setup(t); seed(db);
  const time = fresh().observed_at;
  for (const middle of [{ unavailable: true }, { error: 'timeout' }]) {
    db.exec('UPDATE good_info SET last_checked=NULL,last_success=NULL,price=1000,stock_state=0; DELETE FROM outbox;');
    await acceptPrices(priceRequest([fresh({ observed_at: time - 30 })]), env);
    await acceptPrices(priceRequest([{ id: '123', ...middle, observed_at: time - 10 }], '124'), env);
    const expected = db.prepare('SELECT * FROM good_info').get();
    const count = db.prepare('SELECT COUNT(*) n FROM outbox').get().n;
    for (const older of [fresh({ price: 1, observed_at: time - 20 }),
      { id: '123', unavailable: true, observed_at: time - 20 },
      { id: '123', error: 'late failure', observed_at: time - 20 }]) {
      await acceptPrices(priceRequest([older], '125'), env);
      assert.deepEqual(db.prepare('SELECT * FROM good_info').get(), expected);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n, count);
    }
  }
  assert.equal((await acceptPrices(priceRequest([{ id: '123', error: 'no timestamp' }]), env)).status, 400);
});

test('same-user updates wait for a slow add while another user proceeds', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/add https://www.momoshop.com.tw/product/456');
  incoming(db, 2, '/clearall'); incoming(db, 3, '/start', 20);
  let release, started;
  const waiting = new Promise(r => { started = r; });
  const first = processOneUpdate(env, () => { started(); return new Promise(r => { release = r; }); });
  await waiting;
  assert.equal(await processOneUpdate(env), true);
  assert.equal(db.prepare('SELECT status FROM telegram_update WHERE id=3').get().status, 'done');
  assert.equal(await processOneUpdate(env), false);
  release({ id: '456', name: '商品', price: 100, stock_state: 1 }); await first;
  await processOneUpdate(env);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM user_sub_good WHERE user_id='10' AND state=1").get().n, 0);
});

test('an expired command lease cannot commit after another worker claims it', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/add https://www.momoshop.com.tw/product/456');
  let release, started;
  const waiting = new Promise(r => { started = r; });
  const first = processOneUpdate(env, () => { started(); return new Promise(r => { release = r; }); });
  await waiting;
  db.exec('UPDATE telegram_update SET lease_until=0 WHERE id=1');
  await processOneUpdate(env, async () => ({ id: '456', name: 'new lease', price: 200, stock_state: 1 }));
  release({ id: '456', name: 'expired lease', price: 100, stock_state: 1 });
  await assert.rejects(first, /lease superseded/);
  assert.equal(db.prepare("SELECT price FROM user_sub_good WHERE good_id='456'").get().price, 200);
});

test('exhausted updates block their user only until their active lease expires', async t => {
  const { db, env } = setup(t);
  incoming(db, 1, '/start'); incoming(db, 2, '/clearall');
  db.prepare('UPDATE telegram_update SET attempts=10,lease_until=? WHERE id=1').run(fresh().observed_at + 30);
  assert.equal(await processOneUpdate(env), false);
  db.exec('UPDATE telegram_update SET lease_until=0 WHERE id=1');
  assert.equal(await processOneUpdate(env), true);
  assert.equal(db.prepare('SELECT status FROM telegram_update WHERE id=2').get().status, 'done');
});

test('canceling a subscription permanently expires its queued alerts, including after re-add', async t => {
  for (const command of ['/clearall', 'clear:123', '123']) {
    const { db, env } = setup(t); seed(db);
    await acceptPrices(priceRequest([fresh()]), env);
    if (command === '/clearall') incoming(db, 1, command);
    else incoming(db, 1, '', 10, { message: undefined, callback_query: { from: { id: 10 }, data: command, message: { chat: { id: 10, type: 'private' } } } });
    await processOneUpdate(env);
    incoming(db, 2, '/add https://www.momoshop.com.tw/product/123');
    await processOneUpdate(env, async () => ({ id: '123', name: '商品', price: 950, stock_state: 1 }));
    const sent = [];
    await drainOutbox(env, async (_url, options) => { sent.push(JSON.parse(options.body)); return Response.json({ ok: true }); }, 10);
    assert.equal(sent.filter(m => m.chat_id === '10' && /目前價格為|目前已經可購買/.test(m.text)).length, 0);
    assert.equal(sent.filter(m => m.chat_id === '20' && /目前已經可購買/.test(m.text)).length, 1);
    assert.ok(sent.some(m => m.chat_id === '10' && /已追蹤/.test(m.text)));
  }
});

test('adding a returned product schedules an immediate check without swallowing other users price change', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec("UPDATE good_info SET last_error='product_unavailable',next_check=9999999999");
  incoming(db, 1, '/add https://www.momoshop.com.tw/product/123');
  await processOneUpdate(env, async () => ({ id: '123', name: '回架', price: 700, stock_state: 1 }));
  const good = db.prepare('SELECT * FROM good_info').get();
  assert.equal(good.next_check, 0); assert.equal(good.price, 1000);
  await acceptPrices(priceRequest([fresh({ price: 700 })]), env);
  assert.ok(db.prepare("SELECT id FROM outbox WHERE subscription_id='sub-20'").get());
});

test('public health uses a constant query and detailed health requires authentication', async t => {
  const { env } = setup(t);
  const queries = [];
  const cheap = { DB: { prepare(sql) { queries.push(sql); return { bind() { return this; }, async first() { return { ok: 1 }; } }; } } };
  assert.equal((await worker.fetch(new Request('https://test/health'), cheap, {})).status, 200);
  assert.deepEqual(queries, ['SELECT 1 AS ok']);
  assert.equal((await worker.fetch(new Request('https://test/internal/health'), env, {})).status, 401);
  const result = await worker.fetch(new Request('https://test/internal/health', { headers: { Authorization: 'Bearer sync-secret' } }), env, {});
  assert.equal((await result.json()).pending_messages, 0);
});

test('scheduled prices keep their reserved minutes even with a continuous reply backlog', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/start'); await processOneUpdate(env);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let shops = 0, messages = 0;
  globalThis.fetch = async url => {
    if (new URL(url).hostname === 'api.telegram.org') { messages++; return Response.json({ ok: true }); }
    shops++;
    return Response.json(String(url).endsWith('getInstantGoodsStatus')
      ? { success: true, rtnGoods: { '123': { goodsName: '商品', goodsPriceModel: { basePrice: { price: '900' } } } } }
      : { success: true, rtnGoodsData: { goodsStock: '1' } });
  };
  await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 22, 0, 1) }, env, {});
  assert.equal(shops, 2); assert.equal(messages, 0);
  await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 22, 0, 4) }, env, {});
  assert.ok(messages > 0);
});


test('the final expired add attempt cannot revive subscriptions after a later clearall', async t => {
  for (const markFailed of [false, true]) {
    const { db, env } = setup(t); seed(db);
    incoming(db, 1, '/add https://www.momoshop.com.tw/product/456');
    incoming(db, 2, '/clearall');
    db.exec('UPDATE telegram_update SET attempts=9 WHERE id=1');
    let release, started;
    const waiting = new Promise(r => { started = r; });
    const first = processOneUpdate(env, () => { started(); return new Promise(r => { release = r; }); });
    await waiting;
    db.exec('UPDATE telegram_update SET lease_until=0 WHERE id=1');
    if (markFailed) db.exec("UPDATE telegram_update SET status='failed' WHERE id=1");
    await processOneUpdate(env);
    release({ id: '456', name: 'expired add', price: 100, stock_state: 1 });
    await assert.rejects(first, /lease superseded/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM user_sub_good WHERE user_id='10' AND state=1").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM good_info WHERE id='456'").get().n, 0);
  }
});


test('webhook sends one immediate reply and leaves remaining messages durable for cron', async t => {
  const { db, env } = setup(t); seed(db);
  incoming(db, 1, '/start', 20); await processOneUpdate(env);
  let task;
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const sent = [];
  globalThis.fetch = async (_url, options) => { sent.push(JSON.parse(options.body)); return Response.json({ ok: true }); };
  const update = { update_id: 2, message: { from: { id: 10 }, chat: { id: 10, type: 'private' }, text: '/start' } };
  await worker.fetch(new Request('https://test/webhook', { method: 'POST', body: JSON.stringify(update),
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'local-secret' } }), env, { waitUntil(promise) { task = promise; } });
  await task;
  assert.equal(sent.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox WHERE sent_at IS NULL').get().n, 1);
  await drainOutbox(env, globalThis.fetch, 3);
  assert.equal(sent.length, 2);
});

test('registration rolls back with a failed command transaction', async t => {
  const { db, env } = setup(t);
  incoming(db, 1, '/start');
  db.exec("CREATE TRIGGER reject_reply BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'failure'); END;");
  await assert.rejects(processOneUpdate(env), /failure/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM "user"').get().n, 0);
  assert.equal(db.prepare('SELECT status FROM telegram_update').get().status, 'pending');
});

const noTargetFetch = () => { throw new Error('target settings must not fetch momo'); };
const targetReply = (db, id) => JSON.parse(db.prepare('SELECT payload FROM outbox WHERE id=?').get(`update:${id}:reply`).payload);
const targetState = db => JSON.parse(db.prepare('SELECT pending_action FROM "user" WHERE id=\'10\'').get().pending_action);

test('target settings save formatted prices privately without changing observations or queued notifications', async t => {
  const { db, env } = setup(t); seed(db);
  await acceptPrices(priceRequest([fresh()]), env);
  const queued = db.prepare('SELECT id,payload FROM outbox').all();
  const original = db.prepare('SELECT * FROM good_info').get();
  click(db, 1, 'target:123:2'); await processOneUpdate(env, noTargetFetch);
  assert.equal(targetState(db).page, 2);
  assert.match(targetReply(db, 1).text, /目前通知：低於 \$1,000（預設）/);
  incoming(db, 2, ' 1,200 '); await processOneUpdate(env, noTargetFetch);
  assert.equal(targetState(db), null);
  assert.match(targetReply(db, 2).text, /已設定，價格低於 \$1,200 時通知[\s\S]*最後紀錄價格已低於此門檻/);
  assert.equal(targetReply(db, 2).edit_message_id, undefined);
  assert.deepEqual(db.prepare('SELECT price,target_price FROM user_sub_good ORDER BY user_id').all().map(r => ({ ...r })),
    [{ price: 1000, target_price: 1200 }, { price: 800, target_price: null }]);
  assert.deepEqual(db.prepare('SELECT * FROM good_info').get(), original);
  assert.deepEqual(db.prepare('SELECT id,payload FROM outbox WHERE priority=1').all(), queued);
  incoming(db, 2, '600'); assert.equal(await processOneUpdate(env, noTargetFetch), false);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, 1200);
  click(db, 3, 'target:123:2'); await processOneUpdate(env, noTargetFetch);
  click(db, 4, 'targetreset:3'); await processOneUpdate(env, noTargetFetch);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, null);
  assert.match(targetReply(db, 4).text, /已恢復加入時價格，價格低於 \$1,000/);
  assert.equal(targetReply(db, 4).edit_message_id, 88);
});

test('invalid target amounts keep the active prompt and safe positive integers can be saved', async t => {
  const { db, env } = setup(t); seed(db);
  let id = 1;
  click(db, id++, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
  const pending = targetState(db);
  for (const text of ['0', '-1', '1.5', '1e3', 'NaN', 'abc', '$800', '8,00', '0,800', '1,000,00', '9007199254740992', '', '1 000']) {
    incoming(db, id, text); await processOneUpdate(env, noTargetFetch);
    assert.match(targetReply(db, id++).text, /請輸入大於 0 的整數/);
    assert.deepEqual(targetState(db), pending);
    assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, null);
  }
  incoming(db, id++, '9007199254740991'); await processOneUpdate(env, noTargetFetch);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, Number.MAX_SAFE_INTEGER);
  click(db, id++, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
  incoming(db, id++, '1'); await processOneUpdate(env, noTargetFetch);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, 1);
});

test('old cancel and reset buttons cannot interfere with the latest target selection', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec(`INSERT INTO good_info(id,name,price,stock_state) VALUES ('456','另一件',2000,1);
    INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES ('other','10','456',2000);`);
  click(db, 1, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
  click(db, 2, 'target:456:1'); await processOneUpdate(env, noTargetFetch);
  for (const [id, data] of [[3, 'targetcancel:1'], [4, 'targetreset:1']]) {
    click(db, id, data); await processOneUpdate(env, noTargetFetch);
    assert.equal(targetState(db).goodId, '456');
    assert.equal(targetReply(db, id).edit_message_id, undefined);
  }
  incoming(db, 5, '1500'); await processOneUpdate(env, noTargetFetch);
  assert.deepEqual(db.prepare("SELECT target_price FROM user_sub_good WHERE user_id='10' ORDER BY good_id").all().map(r => r.target_price), [null, 1500]);
  click(db, 6, 'targetreset:2'); await processOneUpdate(env, noTargetFetch);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='other'").get().target_price, 1500);
});

test('navigation, commands and active cancel buttons end target input without changing saved settings', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec("UPDATE user_sub_good SET target_price=700 WHERE user_id='10'");
  let id = 1;
  for (const action of ['button', '/cancel', '/my', '/help', '/unknown', '/add', 'page:0', 'detail:123:0']) {
    const promptId = id++;
    click(db, promptId, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
    if (action === 'button') click(db, id++, `targetcancel:${promptId}`);
    else if (action.startsWith('/')) incoming(db, id++, action);
    else click(db, id++, action);
    await processOneUpdate(env, noTargetFetch);
    const stored = db.prepare('SELECT pending_action FROM "user" WHERE id=\'10\'').get().pending_action;
    assert.equal(stored, action === '/add' ? 'add' : null);
    incoming(db, id++, '600'); await processOneUpdate(env, noTargetFetch);
    assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, 700);
  }
});

test('target callbacks and input require an active subscription owned by the private chat user', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec("UPDATE user_sub_good SET state=0 WHERE user_id='20'");
  click(db, 1, 'target:123:0', 20); await processOneUpdate(env, noTargetFetch);
  assert.match(targetReply(db, 1).text, /已不在你的追蹤清單/);
  click(db, 2, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
  click(db, 3, 'targetreset:2', 20); await processOneUpdate(env, noTargetFetch);
  assert.equal(targetState(db).token, '2');
  db.exec("UPDATE user_sub_good SET state=0 WHERE user_id='10'");
  incoming(db, 4, '500'); await processOneUpdate(env, noTargetFetch);
  assert.match(targetReply(db, 4).text, /已不在你的追蹤清單/);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, null);
  incoming(db, 5, '', 10, { message: undefined, callback_query: { from: { id: 10 }, data: 'target:123:0', message: { chat: { id: -1, type: 'group' } } } });
  await processOneUpdate(env, noTargetFetch);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE id='update:5:reply'").get().n, 0);
});

test('active re-add keeps targets while removal and re-subscription restore the default', async t => {
  const { db, env } = setup(t); seed(db);
  db.exec("UPDATE user_sub_good SET target_price=700 WHERE user_id='10'");
  const fetchGood = async () => ({ id: '123', name: '商品', price: 950, stock_state: 1 });
  incoming(db, 1, '/add https://www.momoshop.com.tw/product/123'); await processOneUpdate(env, fetchGood);
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, 700);
  assert.equal(targetReply(db, 1).reply_markup.inline_keyboard[0][0].callback_data, 'target:123:0');
  click(db, 2, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
  click(db, 3, 'remove:123:0'); await processOneUpdate(env, noTargetFetch);
  assert.equal(targetState(db), null);
  incoming(db, 4, 'https://www.momoshop.com.tw/product/123'); await processOneUpdate(env, fetchGood);
  assert.deepEqual({ ...db.prepare("SELECT price,target_price,state FROM user_sub_good WHERE id='sub-10'").get() },
    { price: 950, target_price: null, state: 1 });
});

test('saving a target and clearing its prompt roll back together if its durable reply fails', async t => {
  const { db, env } = setup(t); seed(db);
  click(db, 1, 'target:123:0'); await processOneUpdate(env, noTargetFetch);
  incoming(db, 2, '700');
  db.exec("CREATE TRIGGER reject_target_reply BEFORE INSERT ON outbox WHEN NEW.id='update:2:reply' BEGIN SELECT RAISE(ABORT, 'reply failure'); END;");
  await assert.rejects(processOneUpdate(env, noTargetFetch), /reply failure/);
  assert.equal(targetState(db).token, '1');
  assert.equal(db.prepare("SELECT target_price FROM user_sub_good WHERE id='sub-10'").get().target_price, null);
});

test('custom thresholds apply strictly per user while price changes and restocks keep existing semantics', async t => {
  for (const price of [900, 800, 799]) {
    const { db, env } = setup(t); seed(db);
    db.exec("UPDATE good_info SET stock_state=1; UPDATE user_sub_good SET target_price=800 WHERE user_id='10'");
    await acceptPrices(priceRequest([fresh({ price })]), env);
    const alerts = db.prepare('SELECT user_id,payload FROM outbox').all();
    assert.equal(alerts.length, price < 800 ? 2 : 0);
    if (alerts.length) {
      assert.match(JSON.parse(alerts.find(a => a.user_id === '10').payload).text, /低於自訂通知價格 800/);
      assert.match(JSON.parse(alerts.find(a => a.user_id === '20').payload).text, /低於加入追蹤時的 800/);
    }
  }
  const { db, env } = setup(t); seed(db);
  db.exec("UPDATE good_info SET price=900,stock_state=1; UPDATE user_sub_good SET target_price=1000 WHERE user_id='10'");
  await acceptPrices(priceRequest([fresh({ price: 950 })]), env);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 1);
  assert.match(JSON.parse(db.prepare('SELECT payload FROM outbox').get().payload).text, /低於自訂通知價格 1000/);
  db.exec("DELETE FROM outbox; UPDATE good_info SET price=950,stock_state=0,last_checked=NULL,last_success=NULL");
  await acceptPrices(priceRequest([fresh({ price: 950 })], '124'), env);
  const restocks = db.prepare('SELECT payload FROM outbox').all().map(r => JSON.parse(r.payload).text);
  assert.equal(restocks.length, 2);
  for (const text of restocks) { assert.match(text, /已經可購買/); assert.doesNotMatch(text, /低於/); }
});
