// Uzum Seller Pro - Haqiqiy Uzum Seller API Token orqali Statistika Ilovasi (PWA)
// Ishga tushirish: node server.js  ->  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || __dirname;
const DB_FILE = path.join(DIR, 'uzum_token_sessions.json');
const UZUM_BASE = 'https://api-seller.uzum.uz/api/seller-openapi';

let db = { sessions: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (raw && typeof raw.sessions === 'object') db.sessions = raw.sessions;
} catch (e) {}

let writeQueue = Promise.resolve();
function saveDB() {
  const snapshot = JSON.stringify(db, null, 2);
  writeQueue = writeQueue
    .then(async () => {
      const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmpFile, snapshot, 'utf8');
      await fs.promises.rename(tmpFile, DB_FILE);
    })
    .catch(err => console.error('Sessiyani saqlashda xatolik:', err));
  return writeQueue;
}

function createSession(apiToken, shopIds) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = {
    apiToken: String(apiToken).trim(),
    shopIds: Array.isArray(shopIds) ? shopIds : [],
    createdAt: Date.now()
  };
  return token;
}

function getSession(req) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || !Object.prototype.hasOwnProperty.call(db.sessions, token)) return null;
  return { token, ...db.sessions[token] };
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', d => {
      total += d.length;
      if (total > maxBytes) {
        reject(new Error("So'rov hajmi juda katta"));
        req.destroy();
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => {
      if (total > maxBytes) return;
      try {
        const str = Buffer.concat(chunks).toString('utf8').trim();
        resolve(str ? JSON.parse(str) : {});
      } catch (e) {
        reject(new Error("Noto'g'ri JSON format"));
      }
    });
    req.on('error', reject);
  });
}

const sendJSON = (res, code, data) => {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
};

// Uzum Seller OpenAPI so'rov yuboruvchi (Authorization: <API_TOKEN>, Bearer ishlatilmaydi)
async function uzumRequest(apiToken, endpointPath) {
  const url = `${UZUM_BASE}${endpointPath}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      'Authorization': String(apiToken).trim(),
      'Accept': 'application/json'
    }
  });
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {}

  if (!resp.ok) {
    const apiMsg =
      (json && (json.message || json.error || (Array.isArray(json.errors) && json.errors[0] && json.errors[0].message))) ||
      `Uzum API javobi: HTTP ${resp.status}`;
    const err = new Error(apiMsg);
    err.status = resp.status;
    err.raw = json || text;
    throw err;
  }
  return json;
}

function parseDateSafe(val) {
  if (!val) return null;
  if (typeof val === 'number') {
    const ms = val < 1e12 ? val * 1000 : val;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

function extractOrdersArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.orders)) return raw.orders;
  if (Array.isArray(raw.content)) return raw.content;
  if (Array.isArray(raw.items)) return raw.items;
  if (raw.payload && Array.isArray(raw.payload.orders)) return raw.payload.orders;
  if (raw.data && Array.isArray(raw.data.orders)) return raw.data.orders;
  if (raw.data && Array.isArray(raw.data.content)) return raw.data.content;
  return [];
}

function extractOrderAmount(order) {
  if (!order || typeof order !== 'object') return 0;
  if (typeof order.totalAmount === 'number') return order.totalAmount;
  if (typeof order.amount === 'number') return order.amount;
  if (typeof order.price === 'number') return order.price;
  if (Array.isArray(order.orderItems)) {
    return order.orderItems.reduce((sum, item) => {
      const p = Number(item.price || item.fullPrice || item.sellPrice || 0);
      const c = Number(item.amount || item.quantity || item.count || 1);
      return sum + p * c;
    }, 0);
  }
  if (Array.isArray(order.items)) {
    return order.items.reduce((sum, item) => {
      const p = Number(item.price || item.fullPrice || item.sellPrice || 0);
      const c = Number(item.amount || item.quantity || item.count || 1);
      return sum + p * c;
    }, 0);
  }
  return 0;
}

function extractOrderStatus(order) {
  const st = String(order.status || order.orderStatus || order.state || '').toUpperCase();
  return st;
}

function isCancelledStatus(st) {
  return st.includes('CANCEL') || st.includes('REJECT') || st.includes('RETURN') || st.includes('VOID');
}

function buildRealStats(shopsList, rawOrdersList, rawProductsList) {
  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth();
  const curDay = now.getDate();

  const shopNames = shopsList.map(s => s.name || s.shopTitle || `Do'kon #${s.id}`).filter(Boolean);
  const shopTitle = shopNames.length ? shopNames.join(', ') : 'Uzum Do‘koni';
  const shopIdsStr = shopsList.map(s => s.id).filter(v => v !== undefined && v !== null).join(', ');

  const daily = { revenue: 0, orders: 0, cancelled: 0, chartLabels: [], chartData: [] };
  const monthly = { revenue: 0, orders: 0, cancelled: 0, chartLabels: [], chartData: [] };
  const yearly = { revenue: 0, orders: 0, cancelled: 0, chartLabels: [], chartData: [] };

  const hourBuckets = new Array(12).fill(0);
  const hourLabels = ['00:00', '02:00', '04:00', '06:00', '08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00', '22:00'];

  const weekBuckets = [0, 0, 0, 0];
  const weekLabels = ['1-7 kun', '8-14 kun', '15-21 kun', '22-31 kun'];

  const monthBuckets = new Array(12).fill(0);
  const monthLabels = ['Yan', 'Fev', 'Mar', 'Apr', 'May', 'Iyun', 'Iyul', 'Avg', 'Sen', 'Okt', 'Noy', 'Dek'];

  const recentOrders = [];

  for (const ord of rawOrdersList) {
    const dt = parseDateSafe(
      ord.createdAt || ord.dateCreated || ord.createdDate || ord.date || ord.timestamp
    );
    const amount = Number(extractOrderAmount(ord)) || 0;
    const st = extractOrderStatus(ord);
    const cancelled = isCancelledStatus(st);
    const idStr = String(ord.id || ord.orderId || ord.number || '#—');

    recentOrders.push({
      id: idStr.startsWith('#') ? idStr : '#' + idStr,
      amount,
      status: st || 'NEW',
      time: dt ? dt.toLocaleString('uz-UZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'Sana ko‘rsatilmagan'
    });

    if (!dt) continue;
    const y = dt.getFullYear();
    const m = dt.getMonth();
    const d = dt.getDate();
    const h = dt.getHours();

    if (y === curYear) {
      yearly.orders += 1;
      if (cancelled) yearly.cancelled += 1;
      else yearly.revenue += amount;
      if (!cancelled) monthBuckets[m] += amount;

      if (m === curMonth) {
        monthly.orders += 1;
        if (cancelled) monthly.cancelled += 1;
        else monthly.revenue += amount;
        if (!cancelled) {
          const wIdx = Math.min(3, Math.floor((d - 1) / 7));
          weekBuckets[wIdx] += amount;
        }

        if (d === curDay) {
          daily.orders += 1;
          if (cancelled) daily.cancelled += 1;
          else daily.revenue += amount;
          if (!cancelled) {
            const hIdx = Math.min(11, Math.floor(h / 2));
            hourBuckets[hIdx] += amount;
          }
        }
      }
    }
  }

  daily.chartLabels = hourLabels;
  daily.chartData = hourBuckets;
  daily.avgCheck = daily.orders > 0 ? Math.round(daily.revenue / daily.orders) : 0;

  monthly.chartLabels = weekLabels;
  monthly.chartData = weekBuckets;
  monthly.avgCheck = monthly.orders > 0 ? Math.round(monthly.revenue / monthly.orders) : 0;

  yearly.chartLabels = monthLabels;
  yearly.chartData = monthBuckets;
  yearly.avgCheck = yearly.orders > 0 ? Math.round(yearly.revenue / yearly.orders) : 0;

  const products = rawProductsList.slice(0, 25).map((p, idx) => {
    const title = p.title || p.name || p.productTitle || p.skuTitle || `Mahsulot #${p.id || idx + 1}`;
    const sku = p.sku || p.skuId || p.barcode || p.id || '—';
    const price = Number(p.purchasePrice || p.price || p.sellPrice || 0);
    const stock = Number(p.quantityActive ?? p.stock ?? p.amount ?? p.quantity ?? 0);
    return {
      name: String(title),
      sku: String(sku),
      price,
      stock
    };
  });

  return {
    shopName: shopTitle,
    shopIds: shopIdsStr,
    shopsCount: shopsList.length,
    totalFetchedOrders: rawOrdersList.length,
    totalFetchedProducts: rawProductsList.length,
    daily,
    monthly,
    yearly,
    products,
    recentOrders: recentOrders.slice(0, 15)
  };
}

async function fetchUzumDashboardData(apiToken, customShopIds = '') {
  const shopsRes = await uzumRequest(apiToken, '/v1/shops');
  let shopsList = [];
  if (Array.isArray(shopsRes)) shopsList = shopsRes;
  else if (shopsRes && Array.isArray(shopsRes.shops)) shopsList = shopsRes.shops;
  else if (shopsRes && Array.isArray(shopsRes.payload)) shopsList = shopsRes.payload;
  else if (shopsRes && Array.isArray(shopsRes.data)) shopsList = shopsRes.data;

  const shopIds = customShopIds
    ? String(customShopIds).split(',').map(s => s.trim()).filter(Boolean)
    : shopsList.map(s => s.id).filter(v => v !== undefined && v !== null);

  if (!shopIds.length) {
    throw new Error("Token ulangan, ammo do'kon (shopId) topilmadi. Do'kon ID ni qo'lda kiriting.");
  }

  const shopIdsParam = encodeURIComponent(shopIds.join(','));
  let allOrders = [];

  try {
    const fbsRes = await uzumRequest(apiToken, `/v2/fbs/orders?shopIds=${shopIdsParam}&page=0&size=100`);
    allOrders = allOrders.concat(extractOrdersArray(fbsRes));
  } catch (e) {
    // FBS buyurtmalar bo'lmasa yoki boshqa holatda davom etadi
  }

  let allProducts = [];
  for (const sid of shopIds.slice(0, 5)) {
    try {
      const prodRes = await uzumRequest(apiToken, `/v1/product/shop/${encodeURIComponent(sid)}`);
      const list = Array.isArray(prodRes)
        ? prodRes
        : (prodRes && (prodRes.skuList || prodRes.products || prodRes.items || prodRes.content || prodRes.data)) || [];
      if (Array.isArray(list)) allProducts = allProducts.concat(list);
    } catch (e) {}
  }

  return {
    shopIds,
    stats: buildRealStats(shopsList, allOrders, allProducts)
  };
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#7000FF"/>
      <stop offset="100%" stop-color="#A100FF"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="115" fill="url(#g)"/>
  <path d="M150 150v120c0 62 44 104 106 104s106-42 106-104V150h-54v118c0 32-21 54-52 54s-52-22-52-54V150h-54z" fill="#fff"/>
  <circle cx="385" cy="135" r="32" fill="#00E676"/>
</svg>`;

const MANIFEST = JSON.stringify({
  name: 'Uzum Seller Token Stats',
  short_name: 'Uzum Stats',
  description: 'Uzum Seller API token orqali haqiqiy kunlik, oylik va yillik statistika',
  start_url: '/',
  display: 'standalone',
  background_color: '#0b0914',
  theme_color: '#7000FF',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }]
});

const SW_CODE = `
const CACHE_NAME = 'uzum-token-stats-v1';
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(['/', '/manifest.json', '/icon.svg'])).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))).then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).pathname.startsWith('/api/')) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
`;

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(PAGE);
    }
    if (req.method === 'GET' && u.pathname === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      return res.end(MANIFEST);
    }
    if (req.method === 'GET' && u.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(SW_CODE);
    }
    if (req.method === 'GET' && u.pathname === '/icon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end(ICON_SVG);
    }

    // API: Uzum Seller API Token bilan kirish
    if (req.method === 'POST' && u.pathname === '/api/token-login') {
      const { apiToken, shopIds } = await readBody(req);
      const cleanToken = String(apiToken || '').trim();
      if (cleanToken.length < 10) {
        return sendJSON(res, 400, { error: "Haqiqiy Uzum Seller API tokenini kiriting" });
      }

      const result = await fetchUzumDashboardData(cleanToken, shopIds);
      const sessionToken = createSession(cleanToken, result.shopIds);
      await saveDB();

      return sendJSON(res, 200, {
        ok: true,
        sessionToken,
        stats: result.stats
      });
    }

    // API: Mavjud sessiya bo'yicha haqiqiy statistikani yangilash
    if (req.method === 'GET' && u.pathname === '/api/stats') {
      const sess = getSession(req);
      if (!sess) return sendJSON(res, 401, { error: 'Sessiya topilmadi, qaytadan token bilan kiring' });

      const result = await fetchUzumDashboardData(sess.apiToken, sess.shopIds.join(','));
      db.sessions[sess.token].shopIds = result.shopIds;
      await saveDB();

      return sendJSON(res, 200, {
        ok: true,
        stats: result.stats
      });
    }

    // API: Chiqish
    if (req.method === 'POST' && u.pathname === '/api/logout') {
      const sess = getSession(req);
      if (sess && Object.prototype.hasOwnProperty.call(db.sessions, sess.token)) {
        delete db.sessions[sess.token];
        await saveDB();
      }
      return sendJSON(res, 200, { ok: true });
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    const status = err.status === 401 || err.status === 403 ? 401 : 400;
    sendJSON(res, status, { error: err.message || 'Uzum API bilan ulanishda xatolik' });
  }
});

// ====================== INTERFEYS (HTML / CSS / JS) ======================
var PAGE = (function(){/*
<!DOCTYPE html>
<html lang="uz" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="theme-color" content="#7000FF">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Uzum Stats">
<link rel="manifest" href="/manifest.json">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/icon.svg">
<title>Uzum Seller Token Stats</title>
<style>
:root {
  --bg: #0b0914;
  --card: #151226;
  --text: #f8f9fa;
  --sub: #9ca3af;
  --primary: #7000FF;
  --primary-light: #9b4dff;
  --green: #00e676;
  --red: #ff5252;
  --orange: #ffab40;
  --border: rgba(255,255,255,0.08);
  --input: #1e1938;
}
[data-theme="light"] {
  --bg: #f3f4f8;
  --card: #ffffff;
  --text: #111827;
  --sub: #6b7280;
  --primary: #7000FF;
  --primary-light: #8a2be2;
  --green: #059669;
  --red: #dc2626;
  --orange: #d97706;
  --border: rgba(0,0,0,0.08);
  --input: #f3f4f6;
}
* { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }
body { background: var(--bg); color: var(--text); min-height: 100vh; transition: background .25s, color .25s; }
.hidden { display: none !important; }

.auth-wrap {
  min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px;
  background: radial-gradient(circle at top right, rgba(112,0,255,0.25), transparent 50%),
              radial-gradient(circle at bottom left, rgba(0,230,118,0.12), transparent 50%);
}
.auth-card {
  width: 100%; max-width: 430px; background: var(--card); border: 1px solid var(--border);
  border-radius: 24px; padding: 30px 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.35); text-align: center;
}
.uzum-logo {
  width: 66px; height: 66px; border-radius: 20px; margin: 0 auto 14px;
  background: linear-gradient(135deg, #7000FF, #a100ff); display: flex; align-items: center;
  justify-content: center; font-size: 32px; font-weight: 900; color: #fff;
}
.auth-card h1 { font-size: 22px; font-weight: 700; margin-bottom: 6px; }
.auth-card p { color: var(--sub); font-size: 13px; margin-bottom: 20px; line-height: 1.45; }
.field { text-align: left; margin-bottom: 14px; }
.field label { display: block; font-size: 12px; color: var(--sub); margin-bottom: 6px; font-weight: 600; }
.field input {
  width: 100%; padding: 13px 15px; border-radius: 14px; border: 1px solid var(--border);
  background: var(--input); color: var(--text); font-size: 14px; outline: none;
}
.field input:focus { border-color: var(--primary); }
.btn-main {
  width: 100%; padding: 14px; border: none; border-radius: 14px; font-size: 15px; font-weight: 700;
  color: #fff; background: linear-gradient(135deg, #7000FF, #9024ff); cursor: pointer; margin-top: 4px;
}
.btn-main:disabled { opacity: .6; cursor: not-allowed; }
.btn-install {
  width: 100%; padding: 12px; border: 1px solid rgba(0,230,118,0.4); border-radius: 14px;
  background: rgba(0,230,118,0.12); color: var(--green); font-weight: 600; font-size: 13px;
  cursor: pointer; margin-top: 12px;
}
.err-msg { color: var(--red); font-size: 13px; min-height: 20px; margin-bottom: 8px; word-break: break-word; }

.topbar {
  position: sticky; top: 0; z-index: 20; background: var(--card); border-bottom: 1px solid var(--border);
  padding: 12px 18px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
}
.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-icon {
  width: 38px; height: 38px; border-radius: 11px; background: linear-gradient(135deg, #7000FF, #a100ff);
  display: flex; align-items: center; justify-content: center; color: #fff; font-weight: 900; font-size: 20px; flex-shrink: 0;
}
.brand-info h2 { font-size: 15px; font-weight: 700; }
.brand-info span { font-size: 12px; color: var(--sub); display: block; }
.actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.icon-btn {
  padding: 8px 12px; border-radius: 12px; border: 1px solid var(--border); background: var(--input);
  color: var(--text); font-size: 13px; font-weight: 600; cursor: pointer;
}
.icon-btn.green { background: rgba(0,230,118,0.15); color: var(--green); border-color: rgba(0,230,118,0.3); }
.icon-btn.red { color: var(--red); }

.container { max-width: 1150px; margin: 0 auto; padding: 20px 16px 60px; }
.controls-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; }
.tabs { display: inline-flex; background: var(--card); padding: 5px; border-radius: 16px; border: 1px solid var(--border); }
.tab { padding: 9px 20px; border-radius: 12px; border: none; background: transparent; color: var(--sub); font-weight: 600; font-size: 14px; cursor: pointer; }
.tab.active { background: var(--primary); color: #fff; }

.kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 20px; }
.kpi { background: var(--card); border: 1px solid var(--border); border-radius: 20px; padding: 18px 20px; }
.kpi-title { font-size: 12px; color: var(--sub); font-weight: 700; margin-bottom: 8px; }
.kpi-val { font-size: 23px; font-weight: 800; margin-bottom: 4px; }
.kpi-sub { font-size: 12px; color: var(--sub); }

.mid-grid { display: grid; grid-template-columns: 2fr 1fr; gap: 16px; margin-bottom: 20px; }
@media(max-width: 850px) { .mid-grid { grid-template-columns: 1fr; } }

.panel { background: var(--card); border: 1px solid var(--border); border-radius: 20px; padding: 20px; }
.panel-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
.panel-head h3 { font-size: 16px; font-weight: 700; }

.chart-box { height: 210px; display: flex; align-items: flex-end; gap: 6px; padding-top: 24px; border-bottom: 1px solid var(--border); }
.bar-col { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; min-width: 0; }
.bar-val { font-size: 10px; color: var(--sub); margin-bottom: 4px; font-weight: 600; white-space: nowrap; }
.bar { width: 100%; max-width: 34px; border-radius: 7px 7px 3px 3px; background: linear-gradient(180deg, #9b4dff, #7000FF); min-height: 4px; }
.bar-lbl { font-size: 10px; color: var(--sub); margin-top: 6px; font-weight: 600; white-space: nowrap; }

.stat-list { display: flex; flex-direction: column; gap: 12px; }
.stat-row { display: flex; justify-content: space-between; align-items: center; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
.stat-row:last-child { border-bottom: none; padding-bottom: 0; }
.stat-row span { color: var(--sub); font-size: 13px; }
.stat-row strong { font-size: 14px; }

.bot-grid { display: grid; grid-template-columns: 1.4fr 1fr; gap: 16px; }
@media(max-width: 850px) { .bot-grid { grid-template-columns: 1fr; } }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
th { font-size: 12px; color: var(--sub); padding: 10px 8px; border-bottom: 1px solid var(--border); }
td { padding: 11px 8px; border-bottom: 1px solid var(--border); font-size: 13px; }
tr:last-child td { border-bottom: none; }
.sku { font-size: 11px; color: var(--sub); display: block; }
.pill { padding: 4px 8px; border-radius: 8px; font-size: 11px; font-weight: 700; background: rgba(112,0,255,0.18); color: var(--primary-light); white-space: nowrap; }
.empty-td { text-align: center; color: var(--sub); padding: 20px 8px; }
</style>
</head>
<body>

<div id="authScreen" class="auth-wrap">
  <div class="auth-card">
    <div class="uzum-logo">U</div>
    <h1>Uzum Seller Token Stats</h1>
    <p>Uzum Seller kabinetidagi <b>API Token</b> orqali do'koningizning haqiqiy kunlik, oylik va yillik buyurtma hamda mahsulot statistikasini ko'ring.</p>
    <div class="field">
      <label>Uzum Seller API Token</label>
      <input id="tokenInp" type="password" placeholder="API kalitni kiriting..." autocomplete="off">
    </div>
    <div class="field">
      <label>Do'kon ID (ixtiyoriy, vergul bilan)</label>
      <input id="shopsInp" type="text" placeholder="Avtomatik aniqlanadi (masalan: 12345)" autocomplete="off">
    </div>
    <div id="authErr" class="err-msg"></div>
    <button id="loginBtn" class="btn-main">Token bilan ulanish</button>
    <button class="btn-install installTrigger hidden">📲 Ilovani telefon / kompyuterga o'rnatish</button>
  </div>
</div>

<div id="appScreen" class="hidden">
  <header class="topbar">
    <div class="brand">
      <div class="brand-icon">U</div>
      <div class="brand-info">
        <h2 id="shopTitle">UZUM DO'KONI</h2>
        <span id="shopMeta">Do'kon ID: —</span>
      </div>
    </div>
    <div class="actions">
      <button class="icon-btn green installTrigger hidden">📲 O'rnatish</button>
      <button id="refreshBtn" class="icon-btn">🔄 Yangilash</button>
      <button id="themeToggle" class="icon-btn">🌙</button>
      <button id="logoutBtn" class="icon-btn red">Chiqish</button>
    </div>
  </header>

  <main class="container">
    <div class="controls-row">
      <div class="tabs">
        <button class="tab active" data-period="daily">Kunlik</button>
        <button class="tab" data-period="monthly">Oylik</button>
        <button class="tab" data-period="yearly">Yillik</button>
      </div>
      <span id="syncStatus" style="font-size:12px;color:var(--sub)">Uzum Seller API dan olingan haqiqiy ma'lumotlar</span>
    </div>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-title">TUSHUM (BEKOR QILINMAGAN)</div>
        <div class="kpi-val" id="kpiRevenue">0 so'm</div>
        <div class="kpi-sub">Tanlangan davr bo'yicha buyurtmalar summasi</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">BUYURTMALAR SONI</div>
        <div class="kpi-val" style="color:var(--green)" id="kpiOrders">0 ta</div>
        <div class="kpi-sub" id="kpiCancelled">Bekor/qaytarilgan: 0 ta</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">O'RTACHA BUYURTMA</div>
        <div class="kpi-val" id="kpiAvg">0 so'm</div>
        <div class="kpi-sub">1 ta buyurtmaga to'g'ri keladigan summa</div>
      </div>
      <div class="kpi">
        <div class="kpi-title">MAHSULOTLAR (SKU)</div>
        <div class="kpi-val" id="kpiProducts">0 ta</div>
        <div class="kpi-sub" id="kpiFetchedOrders">Jami yuklangan buyurtma: 0</div>
      </div>
    </div>

    <div class="mid-grid">
      <div class="panel">
        <div class="panel-head">
          <h3 id="chartTitle">Kunlik tushum dinamikasi</h3>
          <span style="font-size:12px;color:var(--sub)">API ma'lumoti</span>
        </div>
        <div id="chartArea" class="chart-box"></div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h3>Davr tafsilotlari</h3>
        </div>
        <div class="stat-list">
          <div class="stat-row">
            <span>Faol buyurtmalar</span>
            <strong id="detActiveOrders">0 ta</strong>
          </div>
          <div class="stat-row">
            <span>Bekor / qaytarilgan</span>
            <strong style="color:var(--red)" id="detCancelled">0 ta</strong>
          </div>
          <div class="stat-row">
            <span>Ulangan do'konlar</span>
            <strong id="detShopsCount">0 ta</strong>
          </div>
          <div class="stat-row">
            <span>Holat</span>
            <strong style="color:var(--green)">Uzum API ulangan</strong>
          </div>
        </div>
      </div>
    </div>

    <div class="bot-grid">
      <div class="panel">
        <div class="panel-head">
          <h3>📦 Mahsulotlar va qoldiqlar</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Mahsulot</th>
                <th>Narx</th>
                <th>Qoldiq</th>
              </tr>
            </thead>
            <tbody id="prodTable"></tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h3>🧾 Oxirgi buyurtmalar</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Buyurtma</th>
                <th>Summa</th>
                <th>Holat</th>
              </tr>
            </thead>
            <tbody id="orderTable"></tbody>
          </table>
        </div>
      </div>
    </div>
  </main>
</div>

<script>
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredPrompt = e;
  document.querySelectorAll('.installTrigger').forEach(btn => btn.classList.remove('hidden'));
});
window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  document.querySelectorAll('.installTrigger').forEach(btn => btn.classList.add('hidden'));
});
document.querySelectorAll('.installTrigger').forEach(btn => {
  btn.onclick = async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    document.querySelectorAll('.installTrigger').forEach(b => b.classList.add('hidden'));
  };
});

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const fmtMoney = n => Math.round(Number(n) || 0).toLocaleString('ru-RU') + " so'm";
const fmtShort = n => {
  const num = Number(n) || 0;
  if (num >= 1e9) return (num / 1e9).toFixed(1) + ' mlrd';
  if (num >= 1e6) return (num / 1e6).toFixed(1) + ' mln';
  if (num >= 1e3) return Math.round(num / 1e3) + 'k';
  return String(Math.round(num));
};

let currentStats = null;
let currentPeriod = 'daily';
let sessionToken = localStorage.getItem('uzum_session_token') || '';

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('uzum_theme', t);
  $('themeToggle').textContent = t === 'dark' ? '☀️' : '🌙';
}
setTheme(localStorage.getItem('uzum_theme') || 'dark');
$('themeToggle').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');

function showApp(stats) {
  currentStats = stats;
  $('authScreen').classList.add('hidden');
  $('appScreen').classList.remove('hidden');
  renderDashboard();
}

function showAuth() {
  currentStats = null;
  sessionToken = '';
  localStorage.removeItem('uzum_session_token');
  $('appScreen').classList.add('hidden');
  $('authScreen').classList.remove('hidden');
}

async function connectWithToken(apiToken, shopIds) {
  $('authErr').textContent = '';
  $('loginBtn').disabled = true;
  try {
    const res = await fetch('/api/token-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiToken, shopIds })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Token bilan ulanishda xatolik');

    sessionToken = data.sessionToken;
    localStorage.setItem('uzum_session_token', sessionToken);
    $('tokenInp').value = '';
    showApp(data.stats);
  } catch (e) {
    $('authErr').textContent = e.message;
  } finally {
    $('loginBtn').disabled = false;
  }
}

$('loginBtn').onclick = () => connectWithToken($('tokenInp').value, $('shopsInp').value);
$('tokenInp').onkeydown = e => { if (e.key === 'Enter') $('loginBtn').click(); };

$('refreshBtn').onclick = async () => {
  if (!sessionToken) return;
  $('refreshBtn').disabled = true;
  $('syncStatus').textContent = 'Yangilanmoqda...';
  try {
    const res = await fetch('/api/stats', {
      headers: { 'Authorization': 'Bearer ' + sessionToken }
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 401) showAuth();
      throw new Error(data.error || 'Yangilashda xatolik');
    }
    showApp(data.stats);
    $('syncStatus').textContent = 'Yangilandi: ' + new Date().toLocaleTimeString('uz-UZ');
  } catch (e) {
    $('syncStatus').textContent = e.message;
  } finally {
    $('refreshBtn').disabled = false;
  }
};

$('logoutBtn').onclick = async () => {
  try {
    if (sessionToken) {
      await fetch('/api/logout', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + sessionToken }
      });
    }
  } catch (e) {}
  showAuth();
};

document.querySelectorAll('.tab').forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    currentPeriod = tab.dataset.period;
    renderDashboard();
  };
});

function renderDashboard() {
  if (!currentStats) return;
  $('shopTitle').textContent = currentStats.shopName;
  $('shopMeta').textContent = "Do'kon ID: " + (currentStats.shopIds || '—');

  const d = currentStats[currentPeriod] || currentStats.daily;
  const titles = {
    daily: 'Bugungi soatlik tushum dinamikasi',
    monthly: 'Oylik haftalar kesimida tushum',
    yearly: 'Yillik 12 oylik tushum grafigi'
  };

  const activeOrders = Math.max(0, (Number(d.orders) || 0) - (Number(d.cancelled) || 0));

  $('kpiRevenue').textContent = fmtMoney(d.revenue);
  $('kpiOrders').textContent = (Number(d.orders) || 0).toLocaleString('ru-RU') + ' ta';
  $('kpiCancelled').textContent = 'Bekor/qaytarilgan: ' + (Number(d.cancelled) || 0) + ' ta';
  $('kpiAvg').textContent = fmtMoney(d.avgCheck);
  $('kpiProducts').textContent = (Number(currentStats.totalFetchedProducts) || 0) + ' ta';
  $('kpiFetchedOrders').textContent = 'Jami yuklangan buyurtma: ' + (Number(currentStats.totalFetchedOrders) || 0);

  $('detActiveOrders').textContent = activeOrders + ' ta';
  $('detCancelled').textContent = (Number(d.cancelled) || 0) + ' ta';
  $('detShopsCount').textContent = (Number(currentStats.shopsCount) || 0) + ' ta';
  $('chartTitle').textContent = titles[currentPeriod] || titles.daily;

  const chartData = Array.isArray(d.chartData) ? d.chartData : [];
  const chartLabels = Array.isArray(d.chartLabels) ? d.chartLabels : [];
  const maxVal = Math.max(...chartData, 1);

  $('chartArea').innerHTML = chartData.map((val, idx) => {
    const pct = val > 0 ? Math.max(6, Math.round((val / maxVal) * 100)) : 2;
    return `
      <div class="bar-col">
        <span class="bar-val">${esc(fmtShort(val))}</span>
        <div class="bar" style="height:${pct}%"></div>
        <span class="bar-lbl">${esc(chartLabels[idx] || '')}</span>
      </div>
    `;
  }).join('');

  const prods = currentStats.products || [];
  $('prodTable').innerHTML = prods.length ? prods.map(p => `
    <tr>
      <td><strong>${esc(p.name)}</strong><span class="sku">SKU: ${esc(p.sku)}</span></td>
      <td>${esc(fmtShort(p.price))}</td>
      <td><span class="pill">${esc(p.stock)} ta</span></td>
    </tr>
  `).join('') : '<tr><td colspan="3" class="empty-td">Mahsulotlar topilmadi</td></tr>';

  const ords = currentStats.recentOrders || [];
  $('orderTable').innerHTML = ords.length ? ords.map(o => `
    <tr>
      <td><strong>${esc(o.id)}</strong><span class="sku">${esc(o.time)}</span></td>
      <td style="font-weight:600">${esc(fmtShort(o.amount))}</td>
      <td><span class="pill">${esc(o.status)}</span></td>
    </tr>
  `).join('') : '<tr><td colspan="3" class="empty-td">Buyurtmalar topilmadi</td></tr>';
}

(async function initSession() {
  if (!sessionToken) return;
  try {
    const res = await fetch('/api/stats', {
      headers: { 'Authorization': 'Bearer ' + sessionToken }
    });
    if (!res.ok) {
      showAuth();
      return;
    }
    const data = await res.json();
    if (data.ok && data.stats) showApp(data.stats);
  } catch (e) {
    showAuth();
  }
})();
</script>
</body>
</html>
*/}).toString();
PAGE = PAGE.slice(PAGE.indexOf('/*') + 2, PAGE.lastIndexOf('*/'));

server.listen(PORT, () => console.log('Uzum Seller Token Stats ishga tushdi: http://localhost:' + PORT));
