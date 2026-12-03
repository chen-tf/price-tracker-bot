import { productUrl } from './links.js';

const PAGE_SIZE = 5;
const escape = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = value => `$${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
const shorten = (text, length) => {
  const chars = Array.from(text);
  return chars.length > length ? `${chars.slice(0, length - 1).join('')}…` : text;
};

function title(name) {
  return shorten(String(name).replace(/(?:[☆★]+\s*)?限時加碼贈[\s\S]*$/, '').replace(/[☆★]+/g, ' ').replace(/\s+/g, ' ').trim(), 60);
}

function checkedAt(timestamp) {
  if (!timestamp) return '尚無成功查價時間';
  // A fixed UTC+8 offset avoids loading locale data on Workers Free.
  const date = new Date(timestamp * 1000 + 8 * 3600000);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}（台灣）`;
}

function priceLines(good) {
  const threshold = `\n通知：低於 ${money(good.target_price ?? good.original_price)}（${good.target_price == null ? '預設' : '自訂'}）`;
  const baseline = `加入時 ${money(good.original_price)}`;
  if (good.last_error === 'product_unavailable') return `⚠️ 目前查無商品\n最後紀錄 ${money(good.price)} · ${baseline}${threshold}`;
  const diff = good.original_price - good.price;
  const change = diff > 0 ? ` · 📉 降 ${money(diff)}` : diff < 0 ? ` · 📈 漲 ${money(-diff)}` : ' · 價格持平';
  const status = good.last_error ? '\n⚠️ 最近查價失敗，顯示最後紀錄' : good.stock_state === 0 ? '\n目前缺貨' : good.stock_state === 2 ? '\n庫存狀態未知' : '';
  return `<b>${money(good.price)}</b> · ${baseline}${change}${status}${threshold}`;
}

export const backToList = page => ({ inline_keyboard: [[{ text: '返回清單', callback_data: `page:${page}` }]] });

export function listPage(goods, requestedPage = 0) {
  if (!goods.length) return { text: '目前沒有追蹤商品。', reply_markup: { inline_keyboard: [] } };
  const pages = Math.ceil(goods.length / PAGE_SIZE);
  const page = Math.max(0, Math.min(requestedPage, pages - 1));
  const visible = goods.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const items = visible.map((good, i) => `${page * PAGE_SIZE + i + 1}. <a href="${productUrl(good.id)}">${escape(title(good.name))}</a>\n${priceLines(good)}\n最後成功查價：${checkedAt(good.last_success)}`);
  const keyboard = visible.map((good, i) => [{ text: `${page * PAGE_SIZE + i + 1}. ${shorten(title(good.name), 28)} · 詳情`, callback_data: `detail:${good.id}:${page}` }]);
  const navigation = [];
  if (page > 0) navigation.push({ text: '← 上一頁', callback_data: `page:${page - 1}` });
  if (page < pages - 1) navigation.push({ text: '下一頁 →', callback_data: `page:${page + 1}` });
  if (navigation.length) keyboard.push(navigation);
  return { text: `<b>我的追蹤</b> · ${goods.length} 件 · 第 ${page + 1}/${pages} 頁\n\n${items.join('\n\n')}`, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } };
}

export function productDetail(good, page = 0, live = false) {
  return {
    text: `<a href="${productUrl(good.id)}">${escape(shorten(good.name, 500))}</a>\n${priceLines(good)}\n${live ? '即時查價' : '最後成功查價'}：${checkedAt(good.last_success)}`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [
      [{ text: '立即查價', callback_data: `refresh:${good.id}:${page}` }, { text: '取消追蹤', callback_data: `remove:${good.id}:${page}` }],
      [{ text: '設定通知價格', callback_data: `target:${good.id}:${page}` }],
      ...backToList(page).inline_keyboard,
    ] },
  };
}

export function targetPrompt(good, page, token) {
  return {
    text: `${escape(shorten(good.name, 500))}\n最後紀錄價格：${money(good.price)}\n最後成功查價：${checkedAt(good.last_success)}\n目前通知：低於 ${money(good.target_price ?? good.original_price)}（${good.target_price == null ? '預設' : '自訂'}）\n\n請輸入通知價格，例如 8000 或 8,000。\n價格變動且低於此金額時通知，或輸入 /cancel 取消。`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [
      ...(good.target_price == null ? [] : [[{ text: '恢復加入時價格', callback_data: `targetreset:${token}` }]]),
      [{ text: '取消', callback_data: `targetcancel:${token}` }],
      ...backToList(page).inline_keyboard,
    ] },
  };
}

export function targetSaved(good, page, restored = false) {
  const threshold = good.target_price ?? good.original_price;
  return {
    text: `${escape(shorten(good.name, 500))}\n${restored ? '已恢復加入時價格' : '已設定'}，價格低於 ${money(threshold)} 時通知。\n${good.price < threshold ? '最後紀錄價格已低於此門檻，之後價格變動且符合條件時會通知。\n' : ''}最後紀錄價格：${money(good.price)}\n最後成功查價：${checkedAt(good.last_success)}`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [
      [{ text: '修改通知價格', callback_data: `target:${good.id}:${page}` }],
      [{ text: '返回商品詳情', callback_data: `detail:${good.id}:${page}` }],
    ] },
  };
}
