import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { processOneUpdate } from '../src/worker.js';

async function setupRuntime(t) {
  const root = new URL('../src/', import.meta.url);
  const runtime = new Miniflare(convertV4MiniflareOptions({
    name: 'worker-test', compatibilityDate: '2026-11-01',
    modules: ['worker.js', 'sync.js', 'momo.js', 'links.js', 'momo-api.js', 'presentation.js'].map(name => ({
      type: 'ESModule', path: fileURLToPath(new URL(name, root)), contents: readFileSync(new URL(name, root), 'utf8'),
    })),
    d1Databases: ['DB'], bindings: { SYNC_SECRET: 'test-secret', WEBHOOK_SECRET: 'webhook-secret' },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DB');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
    for (const sql of readFileSync(new URL(name, migrations), 'utf8').replace(/^--.*$/gm, '').split(/;(?!\s*END\b)/).filter(s => s.trim())) await db.prepare(sql).run();
  }
  return { runtime, db };
}

test('real workerd and D1 commit price notifications and enforce route authentication', async t => {
  const { runtime, db } = await setupRuntime(t);
  await db.batch([
    db.prepare(`INSERT INTO "user"(id,chat_id) VALUES ('10','10')`),
    db.prepare(`INSERT INTO good_info(id,name,price,stock_state) VALUES ('123','商品',1000,0)`),
    db.prepare(`INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES ('s','10','123',1000)`),
  ]);
  assert.equal((await runtime.dispatchFetch('https://test/internal/tracked-goods')).status, 401);
  const response = await runtime.dispatchFetch('https://test/internal/prices', { method: 'POST',
    headers: { Authorization: 'Bearer test-secret' }, body: JSON.stringify({ run_id: '1', goods: [
      { id: '123', name: '商品', price: 900, stock_state: 1, observed_at: Math.floor(Date.now() / 1000) },
    ] }) });
  assert.equal(response.status, 200);
  assert.equal((await db.prepare('SELECT price FROM good_info').first()).price, 900);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM outbox').first()).n, 1);
  assert.equal((await runtime.dispatchFetch('https://test/health')).status, 200);
  await assert.rejects(db.batch([
    db.prepare("UPDATE good_info SET price=1 WHERE id='123'"),
    db.prepare("INSERT INTO good_info(id,name,price,stock_state) VALUES ('bad','invalid',0,1)"),
  ]));
  assert.equal((await db.prepare('SELECT price FROM good_info').first()).price, 900);
});


test('real D1 persists chatbot targets and workerd applies strict personal thresholds and independent restocks', async t => {
  const { runtime, db } = await setupRuntime(t);
  await db.batch([
    db.prepare(`INSERT INTO "user"(id,chat_id) VALUES ('10','10'),('20','20')`),
    db.prepare(`INSERT INTO good_info(id,name,price,stock_state) VALUES ('123','商品',1000,1)`),
    db.prepare(`INSERT INTO user_sub_good(id,user_id,good_id,price) VALUES ('s10','10','123',1000),('s20','20','123',1000)`),
  ]);
  const timestamp = Math.floor(Date.now() / 1000);
  const updates = [
    { update_id: 1, callback_query: { id: 'c1', from: { id: 10 }, data: 'target:123:0',
      message: { message_id: 88, chat: { id: 10, type: 'private' } } } },
    { update_id: 2, message: { from: { id: 10 }, chat: { id: 10, type: 'private' }, text: '800' } },
  ];
  for (const update of updates) {
    await db.prepare('INSERT INTO telegram_update(id,payload,created_at) VALUES (?,?,?)').bind(update.update_id, JSON.stringify(update), timestamp).run();
    await processOneUpdate({ DB: db }, () => { throw new Error('must not fetch momo'); });
  }
  assert.deepEqual((await db.prepare('SELECT price,target_price FROM user_sub_good ORDER BY user_id').all()).results,
    [{ price: 1000, target_price: 800 }, { price: 1000, target_price: null }]);
  assert.equal((await db.prepare(`SELECT pending_action FROM "user" WHERE id='10'`).first()).pending_action, null);
  const sync = async (price, stock_state, step) => {
    const response = await runtime.dispatchFetch('https://test/internal/prices', { method: 'POST',
      headers: { Authorization: 'Bearer test-secret' }, body: JSON.stringify({ run_id: String(step), goods: [
        { id: '123', name: '商品', price, stock_state, observed_at: timestamp + step },
      ] }) });
    assert.equal(response.status, 200);
  };
  await sync(800, 1, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM outbox WHERE subscription_id='s10'").first()).n, 0);
  await sync(799, 1, 2);
  assert.match(JSON.parse((await db.prepare("SELECT payload FROM outbox WHERE subscription_id='s10'").first()).payload).text, /低於自訂通知價格 800/);
  await sync(900, 0, 3);
  await sync(900, 1, 4);
  const restock = JSON.parse((await db.prepare("SELECT payload FROM outbox WHERE id='sync:4:123:s10'").first()).payload).text;
  assert.match(restock, /已經可購買/);
  assert.doesNotMatch(restock, /低於/);
});
