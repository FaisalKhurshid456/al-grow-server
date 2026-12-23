// Al-Grow order worker — Cloudflare Worker (scheduled cron har minute).
// Customer order seedha provider ko bhejta hai, admin ko nahi bhejna parta.
// Render wala server.js ka wahi logic, sirf Worker shakal me.
//
// Env vars / secrets (Cloudflare Dashboard > Workers > al-grow-worker >
// Settings > Variables and Secrets me dalen, code me kabhi na likhen):
//   SUPABASE_URL          maslan https://aufxzpxxfilmogbovjcq.supabase.co
//   SUPABASE_SERVICE_KEY  service_role key (Secret) — SIRF worker par
//   PROVIDER_API_URL      maslan https://paksocialsmm.com/api/v2
//   PROVIDER_API_KEY      provider panel ki API key (Secret)
//
// Cron: wrangler.toml me "* * * * *" (har minute). Dashboard se bhi
// Worker > Settings > Triggers > Cron Triggers me yehi lagayen.

function log(...args) { console.log(new Date().toISOString(), ...args); }

// Har run ke liye env se config banao (Worker me process.env nahi hota)
function getConfig(env) {
  const cfg = {
    SUPABASE_URL: (env.SUPABASE_URL || '').replace(/\/$/, ''),
    SUPABASE_SERVICE_KEY: env.SUPABASE_SERVICE_KEY || '',
    PROVIDER_API_URL: env.PROVIDER_API_URL || '',
    PROVIDER_API_KEY: env.PROVIDER_API_KEY || '',
  };
  cfg.missing = [];
  if (!cfg.SUPABASE_URL) cfg.missing.push('SUPABASE_URL');
  if (!cfg.SUPABASE_SERVICE_KEY) cfg.missing.push('SUPABASE_SERVICE_KEY');
  if (!cfg.PROVIDER_API_URL) cfg.missing.push('PROVIDER_API_URL');
  if (!cfg.PROVIDER_API_KEY) cfg.missing.push('PROVIDER_API_KEY');
  return cfg;
}

// ---------- Supabase REST (service_role key, RLS bypass) ----------
async function sb(cfg, path, options = {}) {
  const res = await fetch(cfg.SUPABASE_URL + '/rest/v1/' + path, {
    ...options,
    headers: {
      apikey: cfg.SUPABASE_SERVICE_KEY,
      Authorization: 'Bearer ' + cfg.SUPABASE_SERVICE_KEY,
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

// orders table me provider_error column ho to error wahan note karo;
// column na ho to sirf log rakho. (Worker stateless hai, is liye ye
// check har run me dobara hota hai — koi nuqsan nahi.)
async function noteError(cfg, state, orderId, message) {
  log('Order #' + orderId + ' error:', message);
  if (state.errorColumnKnown === false) return;
  try {
    await sb(cfg, 'orders?id=eq.' + orderId, {
      method: 'PATCH',
      body: JSON.stringify({ provider_error: String(message).slice(0, 500) }),
    });
    state.errorColumnKnown = true;
  } catch (e) {
    if (/provider_error/.test(e.message)) state.errorColumnKnown = false;
  }
}

// ---------- Provider API (standard SMM panel v2) ----------
async function providerCall(cfg, params) {
  const body = new URLSearchParams({ key: cfg.PROVIDER_API_KEY, ...params });
  const res = await fetch(cfg.PROVIDER_API_URL, {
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
async function sendPendingOrders(cfg, state) {
  const orders = await sb(cfg,
    'orders?status=eq.pending&provider_order_id=is.null&order=created_at.asc&limit=20' +
    '&select=id,service_id,service_name,link,quantity'
  );
  for (const order of orders || []) {
    // Service ki provider_service_id services table se lo
    let providerServiceId = null;
    try {
      const rows = await sb(cfg,
        'services?id=eq.' + encodeURIComponent(order.service_id) +
        '&select=id,provider,provider_service_id&limit=1'
      );
      if (rows && rows[0]) providerServiceId = rows[0].provider_service_id;
    } catch (e) {
      await noteError(cfg, state, order.id, 'Service lookup fail: ' + e.message);
      continue;
    }
    if (!providerServiceId) {
      await noteError(cfg, state, order.id,
        'Service "' + order.service_id + '" ki provider_service_id set nahi hai. ' +
        'Admin Panel > Services me is service ko provider ki asal service ID se joren, phir order khud chala jayega.');
      continue;
    }

    // Order claim karo (status processing) taake doosra run wohi order
    // dobara na bhej de. Sirf tab claim hoga jab ab bhi pending ho.
    let claimed;
    try {
      claimed = await sb(cfg,
        'orders?id=eq.' + order.id + '&status=eq.pending&provider_order_id=is.null',
        { method: 'PATCH', body: JSON.stringify({ status: 'processing' }) }
      );
    } catch (e) {
      await noteError(cfg, state, order.id, 'Claim fail: ' + e.message);
      continue;
    }
    if (!claimed || !claimed.length) continue; // kisi aur ne le liya

    try {
      const data = await providerCall(cfg, {
        action: 'add',
        service: String(providerServiceId),
        link: order.link,
        quantity: String(order.quantity),
      });
      const providerOrderId = data && (data.order || data.order_id || data.id);
      if (!providerOrderId) throw new Error('Provider jawab me order id nahi: ' + JSON.stringify(data).slice(0, 200));

      await sb(cfg, 'orders?id=eq.' + order.id, {
        method: 'PATCH',
        body: JSON.stringify({
          provider_order_id: String(providerOrderId),
          status: 'processing',
          ...(state.errorColumnKnown === false ? {} : { provider_error: null }),
        }),
      }).catch(async (e) => {
        if (/provider_error/.test(e.message)) {
          state.errorColumnKnown = false;
          await sb(cfg, 'orders?id=eq.' + order.id, {
            method: 'PATCH',
            body: JSON.stringify({ provider_order_id: String(providerOrderId), status: 'processing' }),
          });
        } else throw e;
      });
      state.sentTotal++;
      log('Order #' + order.id + ' provider ko chala gaya, provider order id:', providerOrderId);
    } catch (e) {
      // Fail: status wapis pending taake agle minute dobara koshish ho.
      try {
        await sb(cfg, 'orders?id=eq.' + order.id, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'pending' }),
        });
      } catch (e2) { log('Order #' + order.id + ' pending wapis karna fail:', e2.message); }
      await noteError(cfg, state, order.id, e.message);
    }
  }
}

// ---------- Processing orders ka status provider se check karo ----------
function mapProviderStatus(s) {
  const v = String(s || '').toLowerCase();
  if (v.includes('complete')) return 'completed';
  if (v.includes('partial')) return 'completed';
  if (v.includes('cancel')) return 'cancelled';
  if (v.includes('refund')) return 'cancelled';
  return 'processing';
}

async function checkProcessingOrders(cfg) {
  const orders = await sb(cfg,
    'orders?status=eq.processing&provider_order_id=not.is.null&order=created_at.asc&limit=50' +
    '&select=id,provider_order_id'
  );
  for (const order of orders || []) {
    try {
      const data = await providerCall(cfg, { action: 'status', order: String(order.provider_order_id) });
      const next = mapProviderStatus(data && data.status);
      if (next !== 'processing') {
        await sb(cfg, 'orders?id=eq.' + order.id, {
          method: 'PATCH',
          body: JSON.stringify({ status: next }),
        });
        log('Order #' + order.id + ' (provider ' + order.provider_order_id + ') ->', next,
            data.remains !== undefined ? '(remains: ' + data.remains + ')' : '');
        // Cancelled par refund admin panel se manual karein (double-refund bachao).
      }
    } catch (e) {
      log('Order #' + order.id + ' status check fail:', e.message);
    }
  }
}

async function runOnce(env) {
  const cfg = getConfig(env);
  const state = { errorColumnKnown: null, sentTotal: 0 };
  if (cfg.missing.length) {
    log('Env vars missing hain:', cfg.missing.join(', '));
    return { ok: false, missing: cfg.missing, sentTotal: 0 };
  }
  await sendPendingOrders(cfg, state);
  await checkProcessingOrders(cfg);
  return { ok: true, sentTotal: state.sentTotal, time: new Date().toISOString() };
}

// ---------- Provider API proxy (admin panel ke liye, CORS bypass) ----------
// Panel browser se provider API aksar CORS ki wajah se nahi khulti, is liye
// admin panel yahan POST JSON bhejta hai: {apiUrl, apiKey, action, ...extra}
// Worker provider ko form POST karke us ka JSON wapis kar deta hai.
// Mehfooz hudood: sirf https apiUrl, sirf services/balance/status/refill/
// cancel actions. 'add' (order) yahan se NAHI — order sirf cron bhejta hai.
const PROXY_ALLOWED_ACTIONS = ['services', 'balance', 'status', 'refill', 'cancel'];
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function proxyJson(data, status = 200) {
  return Response.json(data, { status, headers: CORS_HEADERS });
}

async function handleProxy(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'POST') {
    return proxyJson({ error: 'Sirf POST allow hai' }, 405);
  }
  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return proxyJson({ error: 'JSON body ghalat hai' }, 400);
  }
  const { apiUrl, apiKey, action, ...extra } = payload || {};
  if (!apiUrl || !apiKey || !action) {
    return proxyJson({ error: 'apiUrl, apiKey aur action lazmi hain' }, 400);
  }
  let target;
  try {
    target = new URL(apiUrl);
  } catch (e) {
    return proxyJson({ error: 'apiUrl sahi nahi hai' }, 400);
  }
  if (target.protocol !== 'https:') {
    return proxyJson({ error: 'Sirf https apiUrl allow hai' }, 400);
  }
  if (!PROXY_ALLOWED_ACTIONS.includes(String(action))) {
    return proxyJson({ error: 'Ye action proxy se allow nahi hai: ' + action }, 403);
  }
  const params = { key: String(apiKey), action: String(action) };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null) continue;
    params[k] = String(v);
  }
  try {
    const res = await fetch(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (e) {
      return proxyJson({ error: 'Provider ne JSON jawab nahi diya (HTTP ' + res.status + '): ' + text.slice(0, 200) }, 502);
    }
    return proxyJson(data);
  } catch (e) {
    return proxyJson({ error: 'Provider tak pohanch nahi hui: ' + e.message }, 502);
  }
}

export default {
  // Cron trigger — har minute
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runOnce(env).catch((e) => log('Scheduled error:', e.message)));
  },

  // Health check / manual test — browser me worker URL kholen
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/proxy') {
      return handleProxy(request);
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      const cfg = getConfig(env);
      return Response.json({
        ok: !cfg.missing.length,
        service: 'al-grow-worker',
        provider: cfg.PROVIDER_API_URL ? new URL(cfg.PROVIDER_API_URL).host : null,
        missing: cfg.missing,
        time: new Date().toISOString(),
      });
    }
    if (url.pathname === '/run') {
      // Manual ek dafa chalao (test ke liye)
      try {
        const result = await runOnce(env);
        return Response.json(result);
      } catch (e) {
        return Response.json({ ok: false, error: e.message }, { status: 500 });
      }
    }
    return new Response('Not found', { status: 404 });
  },
};
