import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listPage, productDetail, targetPrompt, targetSaved } from '../src/presentation.js';

const good = overrides => ({ id: '8013804', name: '【Philips 飛利浦】咖啡機(EP2220) ☆☆☆限時加碼贈咖啡豆', price: 11900,
  original_price: 16900, stock_state: 1, last_success: 1735689600, ...overrides });

test('compact list links product titles, formats price changes and labels Taiwan observation time', () => {
  const page = listPage([good()]);
  assert.equal(page.parse_mode, 'HTML');
  assert.match(page.text, /<a href="https:\/\/www.momoshop.com.tw\/product\/8013804">【Philips 飛利浦】咖啡機\(EP2220\)<\/a>/);
  assert.match(page.text, /<b>\$11,900<\/b> · 加入時 \$16,900 · 📉 降 \$5,000/);
  assert.match(page.text, /最後成功查價：2025\/01\/01 08:00（台灣）/);
  assert.doesNotMatch(page.text, /加碼贈|☆☆☆/);
  assert.equal(page.reply_markup.inline_keyboard[0][0].callback_data, 'detail:8013804:0');
});

test('unavailable and failed prices clearly remain historical observations', () => {
  const unavailable = listPage([good({ last_error: 'product_unavailable' })]).text;
  assert.match(unavailable, /⚠️ 目前查無商品\n最後紀錄 \$11,900/);
  assert.doesNotMatch(unavailable, /📉|📈/);
  assert.match(listPage([good({ last_error: 'timeout' })]).text, /最近查價失敗，顯示最後紀錄/);
  assert.match(listPage([good({ last_success: null, stock_state: 0 })]).text, /目前缺貨[\s\S]*最後成功查價：尚無成功查價時間/);
  assert.match(listPage([good({ stock_state: 2 })]).text, /庫存狀態未知/);
});

test('list pages contain five goods, clamp removed pages, and navigate both ways', () => {
  const goods = Array.from({ length: 11 }, (_, i) => good({ id: String(i + 1), name: `商品${i + 1}` }));
  const first = listPage(goods);
  assert.match(first.text, /11 件 · 第 1\/3 頁/);
  assert.equal((first.text.match(/<a /g) || []).length, 5);
  assert.deepEqual(first.reply_markup.inline_keyboard.at(-1), [{ text: '下一頁 →', callback_data: 'page:1' }]);
  const middle = listPage(goods, 1);
  assert.match(middle.text, /6\. <a /);
  assert.deepEqual(middle.reply_markup.inline_keyboard.at(-1).map(b => b.callback_data), ['page:0', 'page:2']);
  assert.match(listPage(goods, 999999).text, /第 3\/3 頁/);
  assert.match(listPage(goods.slice(0, 4), 2).text, /第 1\/1 頁/);
  assert.deepEqual(listPage([]).reply_markup.inline_keyboard, []);
});

test('HTML, very long titles, and emoji remain safe within Telegram limits', () => {
  const hostile = good({ name: '<b>A&B</b>" 🧋'.repeat(100) });
  const page = listPage(Array.from({ length: 5 }, () => hostile));
  assert.match(page.text, /&lt;b&gt;A&amp;B&lt;\/b&gt;&quot;/);
  assert.doesNotMatch(page.text, /<b>A&B/);
  // Even the escaped payload stays below the limit, before Telegram parses entities.
  assert.ok(page.text.length < 4096);
  assert.ok(productDetail(hostile).text.length < 4096);
  for (const row of page.reply_markup.inline_keyboard) for (const button of row) assert.ok(Buffer.byteLength(button.callback_data) <= 64);
});

test('details preserve the full title and distinguish higher, unchanged and live prices', () => {
  const detail = productDetail(good(), 2);
  assert.match(detail.text, /加碼贈咖啡豆/);
  assert.deepEqual(detail.reply_markup.inline_keyboard[0].map(b => b.callback_data), ['refresh:8013804:2', 'remove:8013804:2']);
  assert.equal(detail.reply_markup.inline_keyboard.at(-1)[0].callback_data, 'page:2');
  assert.match(productDetail(good({ price: 17000 }), 0, true).text, /📈 漲 \$100[\s\S]*即時查價：/);
  assert.match(productDetail(good({ price: 16900 })).text, /價格持平/);
});

test('notification thresholds distinguish defaults and overrides while preserving original price changes', () => {
  assert.match(listPage([good()]).text, /通知：低於 \$16,900（預設）/);
  for (const last_error of [null, 'product_unavailable', 'timeout']) {
    const custom = good({ target_price: 8000, last_error });
    assert.match(listPage([custom]).text, /通知：低於 \$8,000（自訂）/);
    assert.match(productDetail(custom).text, /加入時 \$16,900/);
  }
  assert.equal(productDetail(good(), 2).reply_markup.inline_keyboard[1][0].callback_data, 'target:8013804:2');
});

test('target prompts and confirmations show saved observations, escaped names and contextual navigation', () => {
  const custom = good({ target_price: 12000, name: '<b>商品</b>' });
  const prompt = targetPrompt(custom, 2, '123');
  assert.match(prompt.text, /&lt;b&gt;商品&lt;\/b&gt;/);
  assert.match(prompt.text, /最後紀錄價格：\$11,900[\s\S]*目前通知：低於 \$12,000（自訂）/);
  assert.deepEqual(prompt.reply_markup.inline_keyboard.map(row => row[0].callback_data), ['targetreset:123', 'targetcancel:123', 'page:2']);
  assert.equal(targetPrompt(good(), 0, '124').reply_markup.inline_keyboard.length, 2);
  const saved = targetSaved(custom, 2);
  assert.match(saved.text, /已設定，價格低於 \$12,000 時通知/);
  assert.match(saved.text, /最後紀錄價格已低於此門檻[\s\S]*2025\/01\/01 08:00（台灣）/);
  assert.equal(saved.reply_markup.inline_keyboard[1][0].callback_data, 'detail:8013804:2');
  assert.doesNotMatch(targetSaved(good({ target_price: 11900 }), 0).text, /已低於此門檻/);
  assert.match(targetSaved(good(), 0, true).text, /已恢復加入時價格/);
  const hostile = good({ name: '&<>"🧋'.repeat(100), target_price: Number.MAX_SAFE_INTEGER });
  for (const payload of [targetPrompt(hostile, 999999, '9999999999'), targetSaved(hostile, 999999), listPage(Array(5).fill(hostile))]) {
    assert.ok(payload.text.length < 4096);
    for (const row of payload.reply_markup.inline_keyboard) for (const button of row) assert.ok(Buffer.byteLength(button.callback_data) <= 64);
  }
});
