// Al-Grow order server — customer order seedha provider ko bhejta hai.
// Koi dependency nahi: Node 18+ ka built-in http + fetch istemal hota hai.
//
// Env vars (Render Dashboard > Environment me dalen, code me kabhi na likhen):
//   SUPABASE_URL          maslan https://aufxzpxxfilmogbovjcq.supabase.co
//   SUPABASE_SERVICE_KEY  service_role key (SIRF server par, browser/frontend me kabhi nahi)
//   PROVIDER_API_URL      maslan https://paksocialsmm.com/api/v2
//   PROVIDER_API_KEY      provider panel ki API key
//   PORT                  Render khud deta hai (local par default 3000)
//   POLL_SECONDS          optional, default 30

const http = require('http');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const PROVIDER_API_URL = process.env.PROVIDER_API_URL || '';
const PROVIDER_API_KEY = process.env.PROVIDER_API_KEY || '';
const PORT = Number(process.env.PORT || 3000);
const POLL_MS = Math.max(5, Number(process.env.POLL_SECONDS || 30)) * 1000;

const missing = [];
if (!SUPABASE_URL) missing.push('SUPABASE_URL');
if (!SUPABASE_SERVICE_KEY) missing.push('SUPABASE_SERVICE_KEY');
if (!PROVIDER_API_URL) missing.push('PROVIDER_API_URL');
if (!PROVIDER_API_KEY) missing.push('PROVIDER_API_KEY');
if (missing.length) {
  console.error('Env vars missing hain:', missing.join(', '));
  console.error('Render Dashboard > apni service > Environment me ye dal kar redeploy karein.');
  // Server phir bhi chale taake health check jawab de aur ghalti nazar aye.
}

let lastRun = null;
let lastError = missing.length ? 'Env vars missing: ' + missing.join(', ') : null;
let sentTotal = 0;
let running = false;
// Fail hue order ko har 30 second provider par dobara na bhejen (balance/API spam
// se bachne ke liye) — in-memory backoff: pehli fail par 1 min, phir barhta hai.
const retryAt = new Map(); // orderId -> {at: timestamp, tries: n}

function log(...args) { console.log(new Date().toISOString(), ...args); }

// ---------- Supabase REST (service_role key, RLS bypass) ----------
async function sb(path, options = {}) {
  const res = await fetch(SUPABASE_URL + '/rest/v1/' + path, {
    ...options,
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.hint || data.code)) || text || res.status;
    throw new Error('Supabase ' + res.status + ': ' + msg);
  }
  return data;
}

// orders table me provider_error column ho (migration.sql chalaya ho) to error
// wahan note karo; column na ho to chup chaap chor do, sirf log rakho.
let errorColumnKnown = null; // null=maloom nahi, true/false
async function noteError(orderId, message) {
  log('Order #' + orderId + ' error:', message);
  if (errorColumnKnown === false) return;
  try {
    await sb('orders?id=eq.' + orderId, {
      method: 'PATCH',
      body: JSON.stringify({ provider_error: String(message).slice(0, 500) }),
    });
    errorColumnKnown = true;
  } catch (e) {
    if (/provider_error/.test(e.message)) errorColumnKnown = false;
  }
}

// ---------- Provider API (standard SMM panel v2) ----------
async function providerCall(params) {
  const body = new URLSearchParams({ key: PROVIDER_API_KEY, ...params });
  const res = await fetch(PROVIDER_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) {
    throw new Error('Provider ne JSON jawab nahi diya (HTTP ' + res.status + '): ' + text.slice(0, 200));
  }
  if (data && data.error) throw new Error('Provider error: ' + data.error);
  return data;
}

// ---------- Pending orders provider ko bhejo ----------
async function sendPendingOrders() {
  const orders = await sb(
    'orders?status=eq.pending&provider_order_id=is.null&order=created_at.asc&limit=20' +
    '&select=id,service_id,service_name,link,quantity'
  );
  for (const order of orders || []) {
    const wait = retryAt.get(order.id);
    if (wait && Date.now() < wait.at) continue;

    // Service ki provider_service_id services table se lo
    let providerServiceId = null;
    try {
      const rows = await sb(
        'services?id=eq.' + encodeURIComponent(order.service_id) +
        '&select=id,provider,provider_service_id&limit=1'
      );
      if (rows && rows[0]) providerServiceId = rows[0].provider_service_id;
    } catch (e) {
      await noteError(order.id, 'Service lookup fail: ' + e.message);
      scheduleRetry(order.id);
      continue;
    }
    if (!providerServiceId) {
      await noteError(order.id,
        'Service "' + order.service_id + '" ki provider_service_id set nahi hai. ' +
        'Admin Panel > Services me is service ko provider ki asal service ID se joren, phir order khud chala jayega.');
      scheduleRetry(order.id);
      continue;
    }

    // Order claim karo (status processing) taake doosra server/run wohi order
    // dobara na bhej de. Sirf tab claim hoga jab ab bhi pending ho.
    let claimed;
    try {
      claimed = await sb(
        'orders?id=eq.' + order.id + '&status=eq.pending&provider_order_id=is.null',
        { method: 'PATCH', body: JSON.stringify({ status: 'processing' }) }
      );
    } catch (e) {
      await noteError(order.id, 'Claim fail: ' + e.message);
      scheduleRetry(order.id);
      continue;
    }
    if (!claimed || !claimed.length) continue; // kisi aur ne le liya

    try {
      const data = await providerCall({
        action: 'add',
        service: String(providerServiceId),
        link: order.link,
        quantity: String(order.quantity),
      });
      const providerOrderId = data && (data.order || data.order_id || data.id);
      if (!providerOrderId) throw new Error('Provider jawab me order id nahi: ' + JSON.stringify(data).slice(0, 200));

      await sb('orders?id=eq.' + order.id, {
        method: 'PATCH',
        body: JSON.stringify({
          provider_order_id: String(providerOrderId),
          status: 'processing',
          ...(errorColumnKnown === false ? {} : { provider_error: null }),
        }),
      }).catch(async (e) => {
        // provider_error column na ho to baghair us ke dobara update karo —
        // provider order id save karna sab se zaroori hai.
        if (/provider_error/.test(e.message)) {
          errorColumnKnown = false;
          await sb('orders?id=eq.' + order.id, {
            method: 'PATCH',
            body: JSON.stringify({ provider_order_id: String(providerOrderId), status: 'processing' }),
          });
        } else throw e;
      });
      retryAt.delete(order.id);
      sentTotal++;
      log('Order #' + order.id + ' provider ko chala gaya, provider order id:', providerOrderId);
    } catch (e) {
      // Fail: status wapis pending taake agli dafa dobara koshish ho.
      try {
        await sb('orders?id=eq.' + order.id, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'pending' }),
        });
      } catch (e2) { log('Order #' + order.id + ' pending wapis karna fail:', e2.message); }
      await noteError(order.id, e.message);
      scheduleRetry(order.id);
    }
  }
}

function scheduleRetry(orderId) {
  const prev = retryAt.get(orderId) || { tries: 0 };
  const tries = prev.tries + 1;
  const delayMs = Math.min(15 * 60 * 1000, 60 * 1000 * Math.pow(2, tries - 1)); // 1,2,4,8,15 min
  retryAt.set(orderId, { at: Date.now() + delayMs, tries });
}

// ---------- Processing orders ka status provider se check karo ----------
function mapProviderStatus(s) {
  const v = String(s || '').toLowerCase();
  if (v.includes('complete')) return 'completed';
  if (v.includes('partial')) return 'completed'; // provider ne jitna kar diya, order band
  if (v.includes('cancel')) return 'cancelled';
  if (v.includes('refund')) return 'cancelled';
  return 'processing'; // pending / in progress / processing
}

async function checkProcessingOrders() {
  const orders = await sb(
    'orders?status=eq.processing&provider_order_id=not.is.null&order=created_at.asc&limit=50' +
    '&select=id,provider_order_id'
  );
  for (const order of orders || []) {
    try {
      const data = await providerCall({ action: 'status', order: String(order.provider_order_id) });
      const next = mapProviderStatus(data && data.status);
      if (next !== 'processing') {
        await sb('orders?id=eq.' + order.id, {
          method: 'PATCH',
          body: JSON.stringify({ status: next }),
        });
        log('Order #' + order.id + ' (provider ' + order.provider_order_id + ') ->', next,
            data.remains !== undefined ? '(remains: ' + data.remains + ')' : '');
        // Note: cancelled par customer balance refund admin panel se manual karein,
        // server khud refund nahi karta (double-refund se bachne ke liye).
      }
    } catch (e) {
      log('Order #' + order.id + ' status check fail:', e.message);
    }
  }
}

async function tick() {
  if (running || missing.length) return;
  running = true;
  try {
    await sendPendingOrders();
    await checkProcessingOrders();
    lastRun = new Date().toISOString();
    lastError = null;
  } catch (e) {
    lastError = e.message;
    log('Tick error:', e.message);
  } finally {
    running = false;
  }
}

// ---------- Health check ----------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: !missing.length,
      service: 'al-grow-server',
      provider: PROVIDER_API_URL ? new URL(PROVIDER_API_URL).host : null,
      lastRun,
      lastError,
      sentTotal,
      time: new Date().toISOString(),
    }, null, 2));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  log('Al-Grow server port', PORT, 'par chal raha hai. Poll har', POLL_MS / 1000, 'second.');
  if (missing.length) log('Env vars missing:', missing.join(', '));
  tick();
  setInterval(tick, POLL_MS);
});
