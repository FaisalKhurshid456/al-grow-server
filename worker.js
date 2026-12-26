// Al-Grow order worker — Cloudflare Worker (scheduled cron har minute).
// Customer order seedha provider ko bhejta hai, admin ko nahi bhejna parta.
// Render wala server.js ka wahi logic, sirf Worker shakal me.
//
// Env vars / secrets (Cloudflare Dashboard > Workers > al-grow-worker >
// Settings > Variables and Secrets me dalen, code me kabhi na likhen):
//   SUPABASE_URL          maslan https://aufxzpxxfilmogbovjcq.supabase.co
//   SUPABASE_SERVICE_KEY  service_role key (Secret) — SIRF worker par
//   PROVIDER_API_URL      (optional fallback) maslan https://paksocialsmm.com/api/v2
//   PROVIDER_API_KEY      (optional fallback) provider panel ki API key (Secret)
//
// MULTI-PROVIDER: asal providers Admin Panel > Providers me save hote hain
// (settings table, key 'providers_api_key_data' — admin-read only). Worker
// service.provider dekh kar usi provider ki apiUrl+apiKey se order bhejta
// hai; wahan na mile to upar wale env PROVIDER_* fallback use hote hain.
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
  // PROVIDER_* env sirf fallback hai — providers settings table se aate hain,
  // is liye in ka na hona worker ko nahi rokta.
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

// ---------- Multi-provider: settings se providers parho ----------
// Admin Panel providers ko settings key 'providers_api_key_data' me JSON
// array ki shakal me save karta hai: [{name, url, api_key}, ...]
// (apiUrl/apiKey/api_url/key naam bhi qabool hain). Ye key admin-read only
// hai; worker service key se parhta hai, customer ko kabhi nahi dikhti.
function slugify(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
// Provider naam normal karo: 'Techsmm.com' / 'www.techsmm.com' / 'TechSMM'
// teeno ek hi provider hain. Pehle slug mismatch ki wajah se TechSMM ki
// 539 services daily rate-refresh se bahar reh jati thin (dead service
// band nahi hoti thi, order us par ja kar fail hota rehta tha).
function providerSlug(v) {
  return slugify(v).replace(/^www-/, '').replace(/-(com|net|org|io|pk|co|in|bd)$/, '');
}
function dispatchHint(message) {
  const m = String(message || '').toLowerCase();
  if (/balance|insufficient|fund|not enough|low balance/.test(m))
    return 'Provider balance kam lag raha hai — Admin > Providers me balance check karke top-up karein, order khud chala jayega.';
  if (/api key|invalid key|unauthorized|authentication|incorrect key/.test(m))
    return 'Provider API key ghalat/expire lag rahi hai — Admin > Providers me sahi key save karein.';
  if (/service.*(not found|invalid|disabled|not exist)|invalid service/.test(m))
    return 'Ye service provider par band/ghayab hai — Admin > Services me isay delete karke dobara import karein, customer ko doosri service dein ya refund karein.';
  if (/link|url|username|invalid.*(quantity|link)|quantity.*(min|max|less|more)/.test(m))
    return 'Link ya quantity provider ko qabool nahi — customer se sahi public link / sahi quantity lein.';
  if (/provider_service_id set nahi/.test(m))
    return 'Service provider se judi nahi hai — Admin > Providers se services dobara import karein.';
  if (/api url\/key nahi mili/.test(m))
    return 'Provider Admin > Providers me add nahi hai — naam, API URL aur key save karein.';
  return 'Provider ne order qabool nahi kiya — Admin > Providers me balance check karein, masla rahe to provider support ko order ki tafseel bhejein.';
}

async function loadProviders(cfg, state) {
  if (state.providers !== undefined) return state.providers;
  state.providers = [];
  try {
    const rows = await sb(cfg,
      'settings?key=eq.providers_api_key_data&select=value&limit=1');
    let raw = rows && rows[0] ? rows[0].value : null;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = null; } }
    const list = Array.isArray(raw) ? raw
      : (raw && typeof raw === 'object' ? Object.entries(raw).map(([name, v]) =>
          (v && typeof v === 'object' ? { name, ...v } : null)).filter(Boolean) : []);
    state.providers = list.map((p) => ({
      name: String(p.name || p.provider || '').trim(),
      url: String(p.url || p.apiUrl || p.api_url || '').trim(),
      key: String(p.api_key || p.apiKey || p.key || '').trim(),
    })).filter((p) => p.url && p.key);
    log('Settings se providers mile:', state.providers.map((p) => p.name || p.url).join(', ') || '(koi nahi)');
  } catch (e) {
    log('Providers settings parhna fail (env fallback chalega):', e.message);
  }
  return state.providers;
}

// Service ke provider naam se sahi provider chuno (case-insensitive / slug
// match, URL host se bhi). Na mile to env PROVIDER_* fallback.
async function resolveProvider(cfg, state, providerName) {
  const providers = await loadProviders(cfg, state);
  const want = providerSlug(providerName);
  if (want) {
    const hit = providers.find((p) => providerSlug(p.name) === want)
      || providers.find((p) => {
        try { return providerSlug(new URL(p.url).hostname) === want; }
        catch (e) { return false; }
      })
      || providers.find((p) => providerSlug(p.name).includes(want) || want.includes(providerSlug(p.name)));
    if (hit) return { ...hit, source: 'settings' };
  }
  if (cfg.PROVIDER_API_URL && cfg.PROVIDER_API_KEY) {
    return { name: providerName || 'env-provider', url: cfg.PROVIDER_API_URL, key: cfg.PROVIDER_API_KEY, source: 'env' };
  }
  return null;
}

// ---------- Provider API (standard SMM panel v2) ----------
async function providerCall(cfg, params, provider) {
  const target = provider && provider.url ? provider : null;
  if (!target) throw new Error('Provider API URL/key nahi mila (Admin Panel > Providers me add karein)');
  const body = new URLSearchParams({ key: target.key, ...params });
  const res = await fetch(target.url, {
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

/* STRICT RULE: ek link par pehla order active (pending/processing) ho to dusra order provider ko NAHI jayega. */ function normOrderLink(v){let n=String(v||'').trim().toLowerCase(); n=n.replace(/^https?:\/\//,'').replace(/^www\./,'').replace(/([?&])(utm_[^=&]+|igsh|igshid|si|feature|ref|_t|_r)=[^&#]*/g,'').replace(/&&+/g,'&').replace(/\?&/g,'?').replace(/[?&]+$/,'').replace(/\/+$/,''); const m=n.match(/^(?:m\.)?(instagram\.com|tiktok\.com|youtube\.com|x\.com|twitter\.com|facebook\.com)\/@?([a-z0-9._-]+)$/); if(m)return m[1]+'/'+m[2]; return n.replace(/^@/,'');} async function fetchActiveOrders(cfg){const all=[]; for(let off=0;off<10000;off+=1000){const rows=await sb(cfg,'orders?status=in.(pending,processing)&select=id,link,status,created_at&order=id.asc&limit=1000&offset='+off); if(!rows||!rows.length)break; all.push(...rows); if(rows.length<1000)break;} return all;} function activeLinkBlocker(active,order){const n=normOrderLink(order.link); if(!n)return null; return active.find(o=>o.id!==order.id&&normOrderLink(o.link)===n&&(o.status==='processing'||!order.id||o.id<order.id))||null;} /* GHALAT LINK ROKNA: malformed, placeholder, ghalat platform, ya post service par sirf profile/username link ho to order provider ko nahi jayega. */ function validateOrderLink(link, serviceName) { const raw = String(link || '').trim(); const svc = String(serviceName || '').toLowerCase(); if (!raw || raw.length < 3) return 'Link khaali ya bohat chhota hai — sahi public link likhein'; if (/\s/.test(raw)) return 'Link me space hai — sahi public link copy karke likhein'; const low = raw.toLowerCase().replace(/^@/, ''); if (/^(test|testing|example|yourlink|your-link|username|user|link|abc|xyz|asdf|none|null|na|n\/a)$/.test(low)) return 'Ye asal link nahi lag raha — apne account/post ka public link likhein'; const postService = /(view|like|comment|share|save|repost|story|live|stream|watch|play)/.test(svc); const platforms = [['tiktok', ['tiktok.com']], ['instagram', ['instagram.com']], ['youtube', ['youtube.com', 'youtu.be']], ['facebook', ['facebook.com', 'fb.watch', 'fb.com']], ['telegram', ['t.me', 'telegram.me', 'telegram.org']], ['twitter', ['twitter.com', 'x.com']], ['snapchat', ['snapchat.com']], ['spotify', ['spotify.com']], ['twitch', ['twitch.tv']], ['discord', ['discord.gg', 'discord.com']], ['pinterest', ['pinterest.com', 'pin.it']], ['linkedin', ['linkedin.com']], ['threads', ['threads.net', 'threads.com']], ['whatsapp', ['whatsapp.com', 'wa.me']]]; const plat = platforms.find(p => svc.includes(p[0]) || (p[0] === 'twitter' && /(^|[^a-z])x([^a-z]|$)/.test(svc))); const isUsername = /^@?[a-z0-9._]{2,40}$/i.test(raw) && !raw.includes('/') && (raw.startsWith('@') || !raw.includes('.')); if (isUsername) { if (postService) return 'Is service ke liye sirf username nahi chalega — asal video/post ka public link dein'; return null; } let u; try { u = new URL(raw.includes('://') ? raw : 'https://' + raw); } catch (e) { return 'Link sahi nahi hai — pura public link likhein, maslan https://www.tiktok.com/@username/video/123'; } const host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, ''); if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || host.split('.').pop().length < 2) return 'Link ka website naam sahi nahi hai — pura public link likhein'; if (['example.com', 'test.com', 'localhost'].includes(host)) return 'Ye test/example link hai — asal public link likhein'; if (plat && !plat[1].some(h => host === h || host.endsWith('.' + h))) return 'Ghalat link: ye service ' + plat[0] + ' ki hai, lekin link ' + host + ' ka diya gaya hai — sahi ' + plat[0] + ' link dein'; const path = u.pathname.replace(/\/+$/, ''); if (postService && (!path || path === '/' || /^\/@?[a-z0-9._-]+$/i.test(path))) return 'Is service ke liye sirf profile link nahi chalega — asal video/post ka public link dein'; return null; } /* Pending orders provider ko bhejo */
async function sendPendingOrders(cfg, state) {
  state.dispatch = { pending: 0, attempted: 0, sent: 0, failed: 0, errors: [] };
  const orders = await sb(cfg,
    'orders?status=eq.pending&provider_order_id=is.null&service_id=neq.child-panel&order=created_at.asc&limit=20' +
    '&select=id,user_id,service_id,service_name,link,quantity,charge'
  );
  state.dispatch.pending = (orders || []).length; state.dispatch.blockedDuplicateLink = 0; let activeOrders = []; try { activeOrders = await fetchActiveOrders(cfg); } catch (e) { log('STRICT active-link check fail, dispatch roka gaya:', e.message); state.dispatch.errors.push({ order: 0, error: 'Active-link check fail: ' + e.message }); return; }
  for (const order of orders || []) {
    state.dispatch.attempted++;
    const failOrder = async (message, providerName) => {
      state.dispatch.failed++;
      state.dispatch.errors.push({
        order: order.id, service_id: order.service_id,
        provider: providerName || '', error: String(message).slice(0, 300),
        hint: dispatchHint(message), at: new Date().toISOString(),
      });
      await noteError(cfg, state, order.id, message);
    };
    const linkError = validateOrderLink(order.link, order.service_name); if (linkError) { try { const claimedBad = await sb(cfg, 'orders?id=eq.' + order.id + '&status=eq.pending&provider_order_id=is.null', { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) }); if (claimedBad && claimedBad.length) { const badCharge = Number(order.charge || 0); if (badCharge > 0 && order.user_id) { const pr = await sb(cfg, 'profiles?id=eq.' + order.user_id + '&select=id,balance&limit=1'); if (pr && pr[0]) await sb(cfg, 'profiles?id=eq.' + order.user_id, { method: 'PATCH', body: JSON.stringify({ balance: Math.round((Number(pr[0].balance || 0) + badCharge) * 100) / 100 }) }); } activeOrders = activeOrders.filter(o => o.id !== order.id); state.dispatch.blockedWrongLink = (state.dispatch.blockedWrongLink || 0) + 1; await noteError(cfg, state, order.id, 'Ghalat link roka gaya: ' + linkError + '. Order provider ko nahi bheja gaya aur Rs ' + badCharge + ' balance me auto refund ho gaya. Sahi public link se dobara order karein.'); log('Wrong link order blocked:', order.id, linkError); } } catch (e) { await failOrder('Wrong link block/refund fail: ' + e.message, ''); } continue; } const dupBlocker = activeLinkBlocker(activeOrders, order); if (dupBlocker) { try { const claimedDup = await sb(cfg, 'orders?id=eq.' + order.id + '&status=eq.pending&provider_order_id=is.null', { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) }); if (claimedDup && claimedDup.length) { const dupCharge = Number(order.charge || 0); if (dupCharge > 0 && order.user_id) { const pr = await sb(cfg, 'profiles?id=eq.' + order.user_id + '&select=id,balance&limit=1'); if (pr && pr[0]) await sb(cfg, 'profiles?id=eq.' + order.user_id, { method: 'PATCH', body: JSON.stringify({ balance: Math.round((Number(pr[0].balance || 0) + dupCharge) * 100) / 100 }) }); } activeOrders = activeOrders.filter(o => o.id !== order.id); state.dispatch.blockedDuplicateLink++; await noteError(cfg, state, order.id, 'Strict rule: is link par Order #' + dupBlocker.id + ' pehle se active hai, is liye ye dusra order provider ko nahi bheja gaya aur Rs ' + dupCharge + ' balance me auto refund ho gaya. Pehla order mukammal hone ke baad dobara order karein.'); log('Duplicate active-link order blocked:', order.id, 'blocker:', dupBlocker.id, 'refund:', dupCharge); } } catch (e) { await failOrder('Duplicate link block/refund fail: ' + e.message, ''); } continue; } /* Service ki provider_service_id services table se lo */
    let providerServiceId = null;
    let serviceProvider = '';
    try {
      const rows = await sb(cfg,
        'services?id=eq.' + encodeURIComponent(order.service_id) +
        '&select=id,provider,provider_service_id&limit=1'
      );
      if (rows && rows[0]) {
        providerServiceId = rows[0].provider_service_id;
        serviceProvider = rows[0].provider || '';
      }
    } catch (e) {
      await failOrder('Service lookup fail: ' + e.message, serviceProvider);
      continue;
    }
    if (!providerServiceId) {
      await failOrder(
        'Service "' + order.service_id + '" ki provider_service_id set nahi hai. ' +
        'Admin Panel > Services me is service ko provider ki asal service ID se joren, phir order khud chala jayega.', serviceProvider);
      continue;
    }
    const provider = await resolveProvider(cfg, state, serviceProvider);
    if (!provider) {
      await failOrder(
        'Provider "' + (serviceProvider || '(naam nahi)') + '" ki API URL/key nahi mili. ' +
        'Admin Panel > Providers me ye provider add karein, phir order khud chala jayega.', serviceProvider);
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
      await failOrder('Claim fail: ' + e.message, serviceProvider);
      continue;
    }
    if (!claimed || !claimed.length) continue; // kisi aur ne le liya

    try {
      const data = await providerCall(cfg, {
        action: 'add',
        service: String(providerServiceId),
        link: order.link,
        quantity: String(order.quantity),
      }, provider);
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
      state.sentTotal++; state.dispatch.sent++;
      log('Order #' + order.id + ' provider "' + (provider.name || provider.url) + '" (' + provider.source + ') ko chala gaya, provider order id:', providerOrderId);
    } catch (e) {
      // Fail: status wapis pending taake agle minute dobara koshish ho.
      try {
        await sb(cfg, 'orders?id=eq.' + order.id, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'pending' }),
        });
      } catch (e2) { log('Order #' + order.id + ' pending wapis karna fail:', e2.message); }
      await failOrder(e.message, provider.name || serviceProvider);
    }
  }
}

// ---------- Processing orders ka status provider se check karo ----------
function mapProviderStatus(s, remains) { /* STRICT: sirf provider ka exact Completed hi panel me Completed hoga. 'Incomplete'/'Not completed' me 'complete' substring hai, pehle ye galti se Completed ban jata tha. Unknown status bhi Completed NAHI. */ const v = String(s || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').replace(/\.+$/, ''); if (['completed','complete','done','finished','success','successful'].includes(v)) { const r = Number(remains); if (Number.isFinite(r) && r > 0) return 'processing'; return 'completed'; } if (['partial','partially completed','partial complete'].includes(v)) return 'partial'; if (['cancelled','canceled','cancel','refunded','refund'].includes(v)) return 'cancelled'; return 'processing'; }

async function checkProcessingOrders(cfg, state) {
  const procOrders = await sb(cfg, 'orders?status=eq.processing&provider_order_id=not.is.null&order=created_at.asc&limit=50&select=id,status,service_id,provider_order_id,user_id,charge,quantity'); const doneOrders = await sb(cfg, 'orders?status=eq.completed&provider_order_id=not.is.null&order=created_at.desc&limit=30&select=id,status,service_id,provider_order_id,user_id,charge,quantity'); const orders = [...(procOrders || []), ...(doneOrders || [])]; /* recent Completed bhi dobara verify: provider complete na kare to panel Completed nahi rahega, same status par wapis */
  for (const order of orders || []) {
    try {
      // Status bhi usi provider se poochho jis par order gaya tha
      let serviceProvider = '';
      try {
        const rows = await sb(cfg,
          'services?id=eq.' + encodeURIComponent(order.service_id) +
          '&select=provider&limit=1');
        if (rows && rows[0]) serviceProvider = rows[0].provider || '';
      } catch (e) { /* provider naam na mile to env fallback */ }
      const provider = await resolveProvider(cfg, state, serviceProvider);
      if (!provider) {
        log('Order #' + order.id + ' status check skip: provider "' + serviceProvider + '" nahi mila');
        continue;
      }
      let data = await providerCall(cfg, { action: 'status', order: String(order.provider_order_id) }, provider).catch((e) => ({ error: e.message })); if (data && data.error) { const allP = await loadProviders(cfg, state).catch(() => []); for (const alt of allP || []) { if (alt === provider || alt.name === provider.name) continue; const d2 = await providerCall(cfg, { action: 'status', order: String(order.provider_order_id) }, alt).catch((e) => ({ error: e.message })); if (d2 && !d2.error && d2.status) { log('Order #' + order.id + ' provider fallback ' + provider.name + ' -> ' + alt.name + ' status ' + d2.status + ' remains ' + d2.remains); data = d2; break; } } } if (data && data.error) throw new Error('Provider error: ' + data.error);
      const next = mapProviderStatus(data && data.status, data && data.remains); /* provider status + remains dono match hon tabhi Completed */ if (order.status === 'completed' && next !== 'completed') log('Order #' + order.id + ' REVERT completed -> ' + next + ' (provider status: ' + (data && data.status) + ', remains: ' + (data && data.remains) + ')');
      if (next === 'cancelled') {
        const st = await loadSettingsMap(cfg, state);
        if (true) { /* STRICT: provider cancel/refund kare to customer ko auto refund lazmi, setting band ho tab bhi */
          await refundCancelledOrder(cfg, state, order);
        } else {
          await sb(cfg, 'orders?id=eq.' + order.id + '&status=in.(processing,completed)', {
            method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }),
          });
          log('Order #' + order.id + ' cancelled (auto refund band hai — admin manual refund kare)');
        }
      } else if (next === 'partial') {
        const st = await loadSettingsMap(cfg, state);
        await refundPartialOrder(cfg, state, order, data, true); /* STRICT: provider partial refund -> customer auto refund */
      } else if (next !== order.status) { /* completed->processing revert bhi yahin hoga */
        await sb(cfg, 'orders?id=eq.' + order.id, {
          method: 'PATCH',
          body: JSON.stringify({ status: next }),
        });
        log('Order #' + order.id + ' (provider ' + order.provider_order_id + ') ->', next,
            data.remains !== undefined ? '(remains: ' + data.remains + ')' : '');
      }
    } catch (e) {
      log('Order #' + order.id + ' status check fail:', e.message);
    }
  }
}


// ---------- Processing orders: provider ko speedup request ----------
// Kuch providers API me action=speedup support karte hain (standard v2 ka
// hissa nahi hai). Jo provider support na kare, use 24 ghante yaad rakhte
// hain taake har ghante spam na ho. Har order par 1 ghante ka cooldown hai
// (auto + manual dono par) — duplicate request nahi jayegi.
// Record admin-only settings key me hai (api_key naam = customer ko nahi dikhta).
const SPEEDUP_COOLDOWN_MS = 60 * 60 * 1000;
const SPEEDUP_UNSUPPORTED_MS = 24 * 60 * 60 * 1000;

async function loadSpeedupLog(cfg, state) {
  if (state.speedupLog !== undefined) return state.speedupLog;
  const st = await loadSettingsMap(cfg, state);
  const logData = parseJsonSetting(st.speedup_log_api_key_data, {});
  if (!logData.orders || typeof logData.orders !== 'object') logData.orders = {};
  if (!logData.unsupported || typeof logData.unsupported !== 'object') logData.unsupported = {};
  const now = Date.now();
  Object.keys(logData.orders).forEach((k) => {
    if (now - (Date.parse((logData.orders[k] || {}).at || '') || 0) > 7 * 24 * 3600 * 1000) delete logData.orders[k];
  });
  Object.keys(logData.unsupported).forEach((k) => {
    if (now - (Date.parse((logData.unsupported[k] || {}).at || '') || 0) > SPEEDUP_UNSUPPORTED_MS) delete logData.unsupported[k];
  });
  state.speedupLog = logData;
  return logData;
}
async function saveSpeedupLog(cfg, state) {
  await saveSetting(cfg, state, 'speedup_log_api_key_data', JSON.stringify(state.speedupLog));
}

async function requestSpeedup(cfg, state, order, by) {
  if (!order || !order.provider_order_id) {
    return { ok: false, error: 'Ye order abhi aage nahi gaya — thori dair baad speedup karein' };
  }
  const logData = await loadSpeedupLog(cfg, state);
  const prev = logData.orders[String(order.id)];
  const prevAt = prev ? (Date.parse(prev.at || '') || 0) : 0;
  if (prevAt && Date.now() - prevAt < SPEEDUP_COOLDOWN_MS) {
    const mins = Math.max(1, Math.ceil((SPEEDUP_COOLDOWN_MS - (Date.now() - prevAt)) / 60000));
    return { ok: false, cooldown: true, retryAfterMin: mins,
      error: 'Order #' + order.id + ' ki speedup request pehle bheji ja chuki hai — dobara ' + mins + ' minute baad bheji ja sakegi' };
  }
  let serviceProvider = '';
  try {
    const rows = await sb(cfg, 'services?id=eq.' + encodeURIComponent(order.service_id) + '&select=provider&limit=1');
    if (rows && rows[0]) serviceProvider = rows[0].provider || '';
  } catch (e) { /* provider naam na mile to env fallback */ }
  const provider = await resolveProvider(cfg, state, serviceProvider);
  if (!provider) return { ok: false, error: 'Speedup request nahi bheji ja saki — support se rabta karein' };
  const pSlug = providerSlug(provider.name || serviceProvider || provider.url);
  const unsup = logData.unsupported[pSlug];
  if (unsup && Date.now() - (Date.parse(unsup.at || '') || 0) < SPEEDUP_UNSUPPORTED_MS) {
    return { ok: false, unsupported: true,
      error: 'Is order par speedup ki sahulat mojood nahi hai — order apni raftaar se chal raha hai, fikar na karein' };
  }
  // Claim pehle likho taake do run/button ek saath duplicate na bhej dein
  logData.orders[String(order.id)] = { at: new Date().toISOString(), by: by || 'auto', status: 'sending', provider: provider.name || serviceProvider };
  await saveSpeedupLog(cfg, state);
  try {
    const data = await providerCall(cfg, {
      action: 'speedup',
      order: String(order.provider_order_id),
      orders: String(order.provider_order_id),
    }, provider);
    logData.orders[String(order.id)] = { at: new Date().toISOString(), by: by || 'auto', status: 'sent',
      provider: provider.name || serviceProvider, result: JSON.stringify(data).slice(0, 200) };
    await saveSpeedupLog(cfg, state);
    log('Order #' + order.id + ' speedup request gayi (' + (by || 'auto') + '), provider order:', order.provider_order_id);
    return { ok: true, message: '⚡ Order #' + order.id + ' ki speedup request bhej di gayi hai — jald mukammal hone ki koshish hogi' };
  } catch (e) {
    const unsupported = /invalid action|unknown action|action.*(not|invalid|unknown)|not support|unsupported|speedup|speed up/i.test(e.message) &&
      !/order.*(not found|invalid)/i.test(e.message);
    logData.orders[String(order.id)] = { at: new Date().toISOString(), by: by || 'auto',
      status: unsupported ? 'unsupported' : 'failed', provider: provider.name || serviceProvider,
      error: String(e.message).slice(0, 200) };
    if (unsupported) logData.unsupported[pSlug] = { at: new Date().toISOString(), error: String(e.message).slice(0, 200) };
    await saveSpeedupLog(cfg, state);
    log('Order #' + order.id + ' speedup fail:', e.message);
    if (unsupported) return { ok: false, unsupported: true,
      error: 'Is order par speedup ki sahulat mojood nahi hai — order apni raftaar se chal raha hai, fikar na karein' };
    return { ok: false, error: 'Speedup request abhi nahi bheji ja saki — kuch dair baad dobara try karein' };
  }
}

// Har ghante: tamam processing orders par speedup request (cooldown andar hai)
async function speedupProcessingHourly(cfg, state) {
  const st = await loadSettingsMap(cfg, state);
  const report = { at: new Date().toISOString(), checked: 0, sent: 0, cooldown: 0, unsupported: 0, failed: 0 };
  state.speedup = report;
  if (!featOnW(st, 'feat_speedup')) return report;
  const logData = await loadSpeedupLog(cfg, state);
  const lastAuto = Date.parse(logData.last_auto_at || '') || 0;
  if (Date.now() - lastAuto < 55 * 60 * 1000) return report; // ghante me ek dafa
  logData.last_auto_at = new Date().toISOString();
  await saveSpeedupLog(cfg, state);
  const orders = await sb(cfg, 'orders?status=eq.processing&provider_order_id=not.is.null&order=created_at.asc&limit=20&select=id,service_id,provider_order_id,user_id');
  for (const order of orders || []) {
    report.checked++;
    try {
      const r = await requestSpeedup(cfg, state, order, 'auto');
      if (r.ok) report.sent++;
      else if (r.cooldown) report.cooldown++;
      else if (r.unsupported) report.unsupported++;
      else report.failed++;
    } catch (e) { report.failed++; log('Auto speedup order #' + order.id + ' fail:', e.message); }
  }
  if (report.checked) log('Auto speedup:', JSON.stringify(report));
  return report;
}

// POST /speedup {orderId} + Bearer token — customer apne order par, admin kisi par bhi
async function handleSpeedup(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai — kuch dair baad dobara try karein' }, 500);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return proxyJson({ ok: false, error: 'Pehle Login karein' }, 401);
  let body;
  try { body = await request.json(); } catch (e) { return proxyJson({ ok: false, error: 'Data ghalat hai — dobara try karein' }, 400); }
  const oid = parseInt(body.orderId || body.order_id || body.id, 10);
  if (!oid) return proxyJson({ ok: false, error: 'Order number theek nahi hai' }, 400);
  try {
    const userRes = await fetch(cfg.SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: cfg.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token },
    });
    if (!userRes.ok) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const user = await userRes.json();
    if (!user || !user.id) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const profRows = await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id) + '&select=id,is_admin,blocked&limit=1');
    const prof = profRows && profRows[0];
    if (prof && prof.blocked) return proxyJson({ ok: false, error: 'Aap ka account band hai — support se rabta karein' }, 403);
    const rows = await sb(cfg, 'orders?id=eq.' + oid + '&select=id,service_id,provider_order_id,user_id,status&limit=1');
    const order = rows && rows[0];
    if (!order) return proxyJson({ ok: false, error: 'Order nahi mila' }, 404);
    const isAdmin = !!(prof && prof.is_admin);
    if (!isAdmin && order.user_id !== user.id) return proxyJson({ ok: false, error: 'Ye order aap ka nahi hai' }, 403);
    if (order.status !== 'processing') {
      return proxyJson({ ok: false, error: 'Speedup sirf processing order par hoti hai — is order ka status: ' + order.status }, 400);
    }
    const state = { errorColumnKnown: null, sentTotal: 0 };
    const r = await requestSpeedup(cfg, state, order, isAdmin ? 'admin' : 'customer');
    return proxyJson(r, r.ok ? 200 : (r.cooldown ? 429 : 400));
  } catch (e) {
    log('Speedup endpoint error:', e.message);
    return proxyJson({ ok: false, error: 'Speedup request nahi bheji ja saki — kuch dair baad dobara try karein' }, 500);
  }
}

// ---------- NAYE FEATURES: settings, provider balance alert, rates fresh ----------
// Settings table se tamam settings parho (service key, admin-only keys समेत)
async function loadSettingsMap(cfg, state) {
  if (state.settingsMap !== undefined) return state.settingsMap;
  state.settingsMap = {};
  try {
    const rows = await sb(cfg, 'settings?select=key,value');
    (rows || []).forEach((r) => { state.settingsMap[r.key] = r.value; });
  } catch (e) { log('Settings parhna fail:', e.message); }
  return state.settingsMap;
}
function featOnW(st, key) {
  const v = st[key];
  return v === undefined || v === '' || v === 'on' || v === 'true' || v === true;
}
async function saveSetting(cfg, state, key, value) {
  await sb(cfg, 'settings', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ key: key, value: String(value) }),
  });
  if (state.settingsMap) state.settingsMap[key] = String(value);
}

// Har ghante: sab providers ka balance check, kam ho to alert settings me
// likho (admin dashboard laal warning dikhata hai). WhatsApp asal bhejna
// bina WhatsApp API ke mumkin nahi — panel alert + WhatsApp button hai.
/* WHATSAPP ALERT: provider balance Rs 50 se kam ho to exact amount ke sath alert. API key settings me: whatsapp_alert_api_key_data JSON {provider:'callmebot', phone:'923147268430', apiKey:'...'} ya {provider:'meta', phone:'923147268430', token:'...', phoneNumberId:'...'}. Key na ho to exact message + wa.me link report me save hota hai. */ async function whatsappLowBalanceAlert(cfg, state, st, list) { const low50 = (list || []).filter(x => x.balance_rs !== null && x.balance_rs !== undefined && x.balance_rs < 50); const report = { at: new Date().toISOString(), threshold_rs: 50, low: low50, sent: false, waiting_whatsapp_api_key: false, message: '', wa_link: '', error: '' }; state.whatsappAlert = report; const alertLog = parseJsonSetting(st.whatsapp_alert_log_api_key_data, {}); if (!alertLog.providers || typeof alertLog.providers !== 'object') alertLog.providers = {}; if (!low50.length) { if (Object.keys(alertLog.providers).length) { alertLog.providers = {}; await saveSetting(cfg, state, 'whatsapp_alert_log_api_key_data', JSON.stringify(alertLog)); } await saveSetting(cfg, state, 'whatsapp_alert_report_api_key_data', JSON.stringify(report)); return report; } const cfgWa = parseJsonSetting(st.whatsapp_alert_api_key_data, {}); const phone = String(cfgWa.phone || st.whatsapp_alert_phone || st.support_whatsapp || '923147268430').replace(/[^0-9]/g, ''); const NL = String.fromCharCode(10); const lines = low50.map(x => 'Provider: ' + x.name + NL + 'Exact balance: Rs ' + Number(x.balance_rs).toFixed(2) + ' (' + x.balance + ' ' + x.currency + ')'); const message = ['Al-Grow Provider Balance Alert', lines.join(NL + NL), 'Balance Rs 50 se kam hai — foran top-up karein, warna orders pending ruk sakte hain.', 'Time: ' + new Date().toLocaleString('en-PK', { timeZone: 'Asia/Karachi' }) + ' PKT'].join(NL); report.message = message; report.wa_link = 'https://wa.me/' + phone + '?text=' + encodeURIComponent(message); const due = low50.filter(x => { const prev = alertLog.providers[x.name]; return !prev || !prev.sent_at || Date.now() - Date.parse(prev.sent_at) > 6 * 3600 * 1000; }); if (!due.length) { report.error = 'Alert pehle bheja ja chuka hai, 6 ghante baad dobara jayega agar balance phir bhi Rs 50 se kam ho'; await saveSetting(cfg, state, 'whatsapp_alert_report_api_key_data', JSON.stringify(report)); return report; } try { const apiKey = cfgWa.apiKey || st.whatsapp_callmebot_api_key || ''; if (cfgWa.provider === 'meta' && cfgWa.token && cfgWa.phoneNumberId) { const res = await fetch('https://graph.facebook.com/v21.0/' + cfgWa.phoneNumberId + '/messages', { method: 'POST', headers: { Authorization: 'Bearer ' + cfgWa.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: 'text', text: { body: message } }) }); if (!res.ok) throw new Error('WhatsApp Meta API ' + res.status + ': ' + (await res.text()).slice(0, 200)); report.sent = true; } else if (apiKey) { const res = await fetch('https://api.callmebot.com/whatsapp.php?phone=' + encodeURIComponent('+' + phone) + '&text=' + encodeURIComponent(message) + '&apikey=' + encodeURIComponent(apiKey)); const txt = await res.text(); if (!res.ok || /error|invalid/i.test(txt)) throw new Error('CallMeBot: ' + txt.slice(0, 200)); report.sent = true; } else { report.waiting_whatsapp_api_key = true; report.error = 'WhatsApp API key set nahi hai — exact amount wala message tayyar hai, key lagte hi auto bhej diya jayega'; } } catch (e) { report.error = e.message; } if (report.sent) { for (const x of low50) alertLog.providers[x.name] = { sent_at: new Date().toISOString(), balance_rs: x.balance_rs, balance: x.balance, currency: x.currency }; await saveSetting(cfg, state, 'whatsapp_alert_log_api_key_data', JSON.stringify(alertLog)); log('WhatsApp low balance alert bheja gaya:', JSON.stringify(low50)); } else { log('WhatsApp low balance alert nahi gaya:', report.error, JSON.stringify(low50)); } await saveSetting(cfg, state, 'whatsapp_alert_report_api_key_data', JSON.stringify(report)); return report; } async function checkProviderBalancesHourly(cfg, state) {
  const st = await loadSettingsMap(cfg, state);
  /* Provider balance Rs 50 se kam ho to WhatsApp alert lazmi (setting band ho tab bhi) */
  const last = Date.parse(st.provider_balance_checked_at || '') || 0;
  if (Date.now() - last < 15 * 60 * 1000) return; // har 15 minute balance check
  const providers = await loadProviders(cfg, state);
  if (!providers.length) return;
  const usdRateBal = parseFloat(st.usd_rate) > 0 ? parseFloat(st.usd_rate) : 276.43; const thrUsd = 50 / usdRateBal; /* WhatsApp alert threshold: Rs 50 */
  const thrRs = 50;
  const list = [];
  for (const p of providers) {
    try {
      const data = await providerCall(cfg, { action: 'balance' }, p);
      const bal = parseFloat(data && data.balance);
      const cur = (data && data.currency) || 'USD';
      const thr = /pkr|rs/i.test(cur) ? thrRs : thrUsd;
      const balanceRs = isFinite(bal) ? Math.round((/pkr|rs/i.test(cur) ? bal : bal * usdRateBal) * 100) / 100 : null; list.push({ name: p.name, balance: isFinite(bal) ? bal : null, currency: cur, balance_rs: balanceRs, low: isFinite(bal) && bal < thr });
    } catch (e) {
      list.push({ name: p.name, balance: null, currency: '', low: false, error: 'Balance check nahi ho saka' });
    }
  }
  try {
    await saveSetting(cfg, state, 'provider_alerts_api_key_data',
      JSON.stringify({ checked_at: new Date().toISOString(), list: list }));
    await saveSetting(cfg, state, 'provider_balance_checked_at', new Date().toISOString());
    const low = list.filter((x) => x.low); try { await whatsappLowBalanceAlert(cfg, state, st, list); } catch (e) { log('WhatsApp balance alert fail:', e.message); }
    log('Provider balance check:', list.map((x) => x.name + '=' + x.balance + ' ' + x.currency).join(', '),
      low.length ? '| KAM BALANCE: ' + low.map((x) => x.name).join(', ') : '| sab theek');
  } catch (e) { log('Provider alert save fail:', e.message); }
}

// Rozana ek dafa: providers se taaza rates. Rate badla ho to margin ke
// saath update, jo service provider par na mile wo band (active=false).
// Manual services (bina provider_service_id) ko haath nahi lagta.
async function refreshProviderRatesDaily(cfg, state, force) { /* AUTO TEST SYSTEM: har 6 ghante provider catalogue se har service test; jo service provider par na mile / rate-min-max kharab / provider configured na ho = work nahi karti: orders wali hide (history + status sync ke liye), bina orders wali DELETE. Manual services ko haath nahi. Provider API fail ho to kuch delete nahi. */
  const st = await loadSettingsMap(cfg, state);
  if (!force && !featOnW(st, 'feat_rate_refresh')) return;
  const last = Date.parse(st.rate_refresh_at || '') || 0;
  if (!force && Date.now() - last < 6 * 60 * 60 * 1000) return; // auto-test har 6 ghante
  const providers = await loadProviders(cfg, state);
  if (!providers.length) return;
  const margin = parseFloat(st.margin_percent); const marginPct = isFinite(margin) ? margin : 60;
  const usd = parseFloat(st.usd_rate); const usdRate = usd > 0 ? usd : 276.43;
  // Apni tamam provider services page by page (1000 limit)
  const mine = [];
  for (let from = 0; from < 100000; from += 1000) {
    const rows = await sb(cfg, 'services?provider_service_id=not.is.null' +
      '&select=id,name,category,rate,min,max,provider,provider_service_id,active' +
      '&order=id&limit=1000&offset=' + from);
    (rows || []).forEach((r) => mine.push(r));
    if (!rows || rows.length < 1000) break;
  }
  log('AUTO-TEST start force=' + !!force + ' providers=' + providers.length + ' services=' + mine.length); let updated = 0, disabled = 0, checked = 0, deleted = 0, added = 0; const qualityMap = {}; const seenMax = (() => { try { return JSON.parse(st.autotest_seen_max_api_key_data || '{}'); } catch (e) { return {}; } })(); const newSeenMax = { ...seenMax }; /* rating/review API me nahi, is liye refill/cancel/average_time quality signals */ const lines = []; const deadHide = []; const deadDel = []; const usedSvc = new Set(); let ordersOk = false; try { for (let f2 = 0; f2 < 100000; f2 += 1000) { const orows = await sb(cfg, 'orders?select=service_id&limit=1000&offset=' + f2); (orows || []).forEach((o) => { if (o.service_id != null) usedSvc.add(String(o.service_id)); }); if (!orows || orows.length < 1000) break; } ordersOk = true; } catch (e) { log('AutoTest orders load fail, delete skip sirf hide hoga:', e.message); } const killSvc = (r, why) => { lines.push('AUTO-TEST dead #' + r.id + ' ' + (r.name || '') + ' (' + why + ')'); if (!ordersOk || usedSvc.has(String(r.id))) { if (r.active) { deadHide.push({ ...r, active: false }); disabled++; } } else if (!deadDel.includes(r.id)) deadDel.push(r.id); };
  for (const p of providers) {
    let raw;
    try { raw = await providerCall(cfg, { action: 'services' }, p); }
    catch (e) { lines.push(p.name + ': fail (' + e.message + ')'); continue; }
    if (!Array.isArray(raw) || raw.length < 10) { lines.push(p.name + ': services list nahi mili/bohat choti, auto-test skip, kuch delete nahi'); continue; }
    const byId = {};
    raw.forEach((s) => { byId[String(s.service)] = s; });
    const rows = mine.filter((r) => providerSlug(r.provider) === providerSlug(p.name) &&
      String(r.provider_service_id || '').trim() !== '');
    const ups = [];
    rows.forEach((r) => {const _pn=String((r.name||'')+' '+(r.category||'')).normalize('NFKD').toLowerCase();if(!/facebook|\bfb\b|tiktok|tik tok|instagram/.test(_pn)){killSvc(r);return;}const _pn=String((r.name||'')+' '+(r.category||'')).normalize('NFKD').toLowerCase();if(!/facebook|\bfb\b|tiktok|tik tok|instagram/.test(_pn)){killSvc(r);return;}const _pn=String((r.name||'')+' '+(r.category||'')).normalize('NFKD').toLowerCase();if(!/facebook|\bfb\b|tiktok|tik tok|instagram/.test(_pn)){killSvc(r);return;}
      checked++;
      const s = byId[String(r.provider_service_id)];
      if (!s) { killSvc(r, 'provider catalogue me nahi'); return; }
      const cost = parseFloat(s.rate);
      if (!(cost > 0) || !(parseInt(s.min) > 0) || !(parseInt(s.max) >= parseInt(s.min))) { killSvc(r, 'rate/min/max kharab'); return; }
      const newRate = Math.round(cost * usdRate * (1 + marginPct / 100) * 100) / 100;
      const newMin = parseInt(s.min) || r.min;
      const newMax = parseInt(s.max) || r.max;
      if (newRate !== Number(r.rate) || newMin !== Number(r.min) || newMax !== Number(r.max)) {
        ups.push({ ...r, rate: newRate, min: newMin, max: newMax, active: r.active }); /* hidden service ko auto-test khud active NAHI karega */
        updated++;
      }
    });
    for (let i = 0; i < ups.length; i += 100) {
      await sb(cfg, 'services', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(ups.slice(i, i + 100)),
      });
    }
    raw.forEach((s) => { qualityMap[providerSlug(p.name) + ':' + s.service] = s; }); /* PROVIDER REVIEWS/RATINGS CHECK: catalogue fields me rating/review/score hai ya nahi, report me likho; ho to aage scoring me use hoga. */ const catFields = Array.from(new Set(raw.slice(0, 300).flatMap((s) => Object.keys(s || {})))); const ratingFields = catFields.filter((k) => /rating|review|score|star|feedback|success|quality/i.test(k)); lines.push('AUTO-TEST ' + p.name + ' catalogue fields: ' + catFields.join(',') + ' | rating/review fields: ' + (ratingFields.length ? ratingFields.join(',') : 'KOI NAHI')); /* NEW SERVICE AUTO-ADD: provider catalogue me panel se zyada ID wali nayi service, auto-test pass (rate/min/max/type/name theek) ho to margin laga kar Active add. Purani backlog flood nahi hogi. */ const catMax = raw.reduce((m, s) => Math.max(m, parseInt(s.service) || 0), 0); const slugKey = providerSlug(p.name); const maxId = seenMax[slugKey] != null ? Number(seenMax[slugKey]) : catMax; newSeenMax[slugKey] = catMax; /* prune ki hui service dobara add nahi hogi */ const haveIds = new Set(rows.map((r) => String(r.provider_service_id))); const newRows = raw.filter((s) => { const sid = parseInt(s.service); const c = parseFloat(s.rate); return sid > maxId && !haveIds.has(String(s.service)) && c > 0 && parseInt(s.min) > 0 && parseInt(s.max) >= parseInt(s.min) && String(s.type || 'Default').toLowerCase() === 'default' && !!s.name && !!s.category && !/custom comment|poll|vote|report|abuse|spam|hack|password|otp|bot account|ads settings|authorization|promote access|lq |low quality/i.test(String(s.name) + ' ' + String(s.category)); }).sort((a, b) => parseInt(b.service) - parseInt(a.service)).slice(0, 50).map((s) => ({ id: slugify(p.name) + '-' + s.service, name: String(s.name).slice(0, 300), category: String(s.category).slice(0, 200), rate: Math.round(parseFloat(s.rate) * usdRate * (1 + marginPct / 100) * 100) / 100, min: parseInt(s.min), max: parseInt(s.max), provider: p.name, provider_service_id: String(s.service), active: true })).filter((r) => r.rate > 0); for (let i = 0; i < newRows.length; i += 100) { try { await sb(cfg, 'services', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify(newRows.slice(i, i + 100)) }); added += newRows.slice(i, i + 100).length; } catch (e) { log('AutoTest new add fail:', e.message); } } newRows.forEach((r) => lines.push('AUTO-TEST new add: ' + r.id + ' ' + r.name)); lines.push(p.name + ': ' + rows.length + ' services check huin, nayi add ' + newRows.length);
  }
  try {
    await saveSetting(cfg, state, 'rate_refresh_report_api_key_data',
      JSON.stringify({ at: new Date().toISOString(), checked: checked, updated: updated, disabled: disabled, lines: lines }));
    await saveSetting(cfg, state, 'rate_refresh_at', new Date().toISOString());
  } catch (e) { log('Rate refresh report save fail:', e.message); }
  /* CATEGORY PRUNE: har category me sirf 1-2 best services. Score = rate, no-drop/non-drop/lifetime/refill/guarantee aur fast/instant ko faida, high-drop ko sakht penalty. Extra: orders wali hide, bina orders DELETE. */ const deadIds = new Set([...deadDel.map(String), ...deadHide.map((r) => String(r.id))]); const byCat = {}; mine.filter((r) => r.active && !deadIds.has(String(r.id))).forEach((r) => { const base = String(r.category || 'Other').replace(/\[(cheapest|premium)\]/gi, '').trim().toLowerCase() || 'other'; (byCat[base] = byCat[base] || []).push(r); }); Object.keys(byCat).forEach((base) => { const arr = byCat[base]; if (arr.length <= 2) return; const scored = arr.map((r) => { const t = (String(r.name || '') + ' ' + String(r.category || '')).toLowerCase(); let f = 1; if (/no[ -]?drop|non[ -]?drop|no drop/.test(t)) f *= 0.6; if (/lifetime|refill|guarantee|guaranteed/.test(t)) f *= 0.8; if (/instant|fast|speed|quick/.test(t)) f *= 0.9; if (/high drop|full drop|drop rate|not stable/.test(t)) f *= 4; if (/no refill|no-refill/.test(t)) f *= 4; if (/hq|high quality|real|premium|organic/.test(t)) f *= 0.75; if (/bot|lq|low quality|fake|cheap data|apps data/.test(t)) f *= 3; /* QUALITY PAR KOI COMPROMISE NAHI: sasti lekin bot/LQ/no-refill service best nahi banegi */ const q = qualityMap[providerSlug(r.provider) + ':' + r.provider_service_id] || {}; if (q.refill === true || q.refill === 'true' || q.refill === 1) f *= 0.7; else if (q.refill === false || q.refill === 'false') { const fastNR = /instant|fast|quick/.test(t) || /minute/.test(String(q.average_time || '').toLowerCase()); const noDropNR = /no[ -]?drop|non[ -]?drop|lifetime/.test(t); f *= (fastNR && noDropNR) ? 1.2 : 10; } /* no-refill SIRF fast + no-drop ho to rakho, warna bohat peeche */ if (q.cancel === true || q.cancel === 'true') f *= 0.9; const at = String(q.average_time || '').toLowerCase(); const atm = at.match(/([0-9.]+)\s*(minute|hour|day)/); if (atm) { const mins = parseFloat(atm[1]) * (atm[2] === 'day' ? 1440 : atm[2] === 'hour' ? 60 : 1); if (mins <= 60) f *= 0.85; else if (mins > 1440) f *= 1.6; } return { r: r, score: (Number(r.rate) || 999999) * f }; }).sort((a, b) => a.score - b.score); scored.slice(2).forEach((x) => killSvc(x.r, 'category [' + base + '] me sirf 1-2 best rakhe')); lines.push('AUTO-TEST category ' + base + ': rakhe ' + scored.slice(0, 2).map((x) => x.r.id).join(', ') + ' | extra ' + (scored.length - 2)); }); const slugs = new Set(providers.map((p) => providerSlug(p.name))); mine.forEach((r) => { if (String(r.provider_service_id || '').trim() !== '' && !slugs.has(providerSlug(r.provider))) { checked++; killSvc(r, 'provider configured nahi: ' + (r.provider || 'khali')); } }); for (let i = 0; i < deadHide.length; i += 100) { try { await sb(cfg, 'services', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify(deadHide.slice(i, i + 100)) }); } catch (e) { log('AutoTest hide fail:', e.message); } } for (let i = 0; i < deadDel.length; i += 100) { const chunk = deadDel.slice(i, i + 100); try { await sb(cfg, 'services?id=in.(' + chunk.map((x) => '"' + String(x).replace(/"/g, '') + '"').join(',') + ')', { method: 'DELETE' }); deleted += chunk.length; } catch (e) { log('AutoTest delete fail:', e.message); } } try { await saveSetting(cfg, state, 'autotest_seen_max_api_key_data', JSON.stringify(newSeenMax)); } catch (e) { log('AutoTest seen-max save fail:', e.message); } try { await saveSetting(cfg, state, 'service_autotest_report_api_key_data', JSON.stringify({ at: new Date().toISOString(), checked: checked, updated: updated, hidden_dead: disabled, deleted_dead: deleted, added_new: added, lines: lines.slice(0, 200) })); } catch (e) { log('AutoTest report save fail:', e.message); } log('AUTO-TEST services:', 'check', checked, 'update', updated, 'dead-hide', disabled, 'dead-delete', deleted); return { checked: checked, updated: updated, added_new: added, hidden_dead: disabled, deleted_dead: deleted, lines: lines.slice(0, 80) };
}

// Order cancel/fail par customer balance khud wapis (auto refund).
// Duplicate guard: status sirf processing se cancelled claim hota hai —
// jo order pehle cancelled ho chuka, us par dobara refund nahi hota.
async function refundCancelledOrder(cfg, state, order) {
  const claimed = await sb(cfg,
    'orders?id=eq.' + order.id + '&status=in.(processing,completed)',
    { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) });
  if (!claimed || !claimed.length) {
    log('Order #' + order.id + ' refund skip — status pehle badal chuka (duplicate guard)');
    return false;
  }
  const charge = Number(order.charge || 0);
  if (charge > 0 && order.user_id) {
    const rows = await sb(cfg, 'profiles?id=eq.' + order.user_id + '&select=id,balance&limit=1');
    if (rows && rows[0]) {
      const newBal = Math.round((Number(rows[0].balance || 0) + charge) * 100) / 100;
      await sb(cfg, 'profiles?id=eq.' + order.user_id, {
        method: 'PATCH', body: JSON.stringify({ balance: newBal }),
      });
      log('Order #' + order.id + ' cancelled — Rs ' + charge + ' customer ko auto refund, naya balance Rs ' + newBal);
    } else {
      log('Order #' + order.id + ' refund fail — profile nahi mili');
    }
  }
  await noteError(cfg, state, order.id,
    'Provider ne order cancel kiya — Rs ' + charge + ' customer balance me auto refund ho gaya.');
  return true;
}


// Partial order: jitna deliver nahi hua (remains), charge ka utna hissa
// customer balance me auto wapis. Duplicate guard: status sirf
// processing se partial claim hota hai — dobara run par refund nahi hota.
async function refundPartialOrder(cfg, state, order, data, autoRefund) {
  const claimed = await sb(cfg,
    'orders?id=eq.' + order.id + '&status=in.(processing,completed)',
    { method: 'PATCH', body: JSON.stringify({ status: 'partial' }) });
  if (!claimed || !claimed.length) {
    log('Order #' + order.id + ' partial refund skip — status pehle badal chuka (duplicate guard)');
    return false;
  }
  const qty = Number(order.quantity || 0);
  const remains = Math.max(0, Math.min(Number(data && data.remains || 0), qty || 0));
  const charge = Number(order.charge || 0);
  const refund = (qty > 0 && remains > 0)
    ? Math.round(charge * remains / qty * 100) / 100 : 0;
  if (!autoRefund) {
    await noteError(cfg, state, order.id,
      'Partial order — ' + remains + '/' + qty + ' deliver nahi hua, Rs ' + refund +
      ' refund banta hai (auto refund band hai — admin manual refund kare).');
    return true;
  }
  if (refund > 0 && order.user_id) {
    const rows = await sb(cfg, 'profiles?id=eq.' + order.user_id + '&select=id,balance&limit=1');
    if (rows && rows[0]) {
      const newBal = Math.round((Number(rows[0].balance || 0) + refund) * 100) / 100;
      await sb(cfg, 'profiles?id=eq.' + order.user_id, {
        method: 'PATCH', body: JSON.stringify({ balance: newBal }),
      });
      log('Order #' + order.id + ' partial — Rs ' + refund + ' customer ko auto refund, naya balance Rs ' + newBal);
    } else {
      log('Order #' + order.id + ' partial refund fail — profile nahi mili');
    }
  }
  await noteError(cfg, state, order.id,
    'Partial order — ' + remains + '/' + qty + ' deliver nahi hua, Rs ' + refund +
    ' aap ke balance me auto refund ho gaya.');
  return true;
}

// Aakhri dispatch report admin-only settings key me save karo taake Admin
// Orders/Dashboard me pending order ki ASAL wajah nazar aye. Pehle error
// sirf worker log / provider_error column me jata tha aur admin ko kuch
// nazar nahi aata tha — customer kehta tha order place nahi hua, wajah
// kisi ko maloom nahi hoti thi. Key me 'api_key' hai is liye RLS se ye
// sirf admin ko milti hai, customer ko provider ka naam nahi dikhta.
async function saveDispatchReport(cfg, state) {
  const d = state.dispatch;
  if (!d || (!d.pending && !d.sent)) return;
  const report = {
    at: new Date().toISOString(), pending: d.pending, attempted: d.attempted,
    sent: d.sent, failed: d.failed, blockedDuplicateLink: d.blockedDuplicateLink || 0, blockedWrongLink: d.blockedWrongLink || 0, waitingProviderBalance: d.waitingProviderBalance || 0, errors: d.errors.slice(0, 20),
  };
  try {
    const st = await loadSettingsMap(cfg, state);
    let prev = null;
    try { prev = JSON.parse(st.dispatch_report_api_key_data || 'null'); } catch (e) { prev = null; }
    const sig = (r) => r ? [r.pending, r.sent, r.failed,
      (r.errors || []).map((x) => x.order + ':' + x.error).join('|')].join('/') : '';
    if (sig(prev) === sig(report)) return; // wahi haal hai, har minute likhne ki zaroorat nahi
    await saveSetting(cfg, state, 'dispatch_report_api_key_data', JSON.stringify(report));
    log('Dispatch report save:', 'pending', d.pending, 'sent', d.sent, 'failed', d.failed);
  } catch (e) { log('Dispatch report save fail:', e.message); }
}

/* AUTO SELF SYSTEM (har ghante): 1) 12 ghante se zyada pending (provider ko gaya hi nahi) cancel + full refund, processing par speedup. 2) Completed order par drop (remains wapis) ho to provider refill, na ho to partial/cancelled refund. 3) Partial refund jo na mila ho wo ek dafa claim-guard se de do. Provider-deleted services auto-test (6 ghante) remove karta hai. */ async function autoSelfSystem(cfg, state) { const st = await loadSettingsMap(cfg, state); const report = { at: new Date().toISOString(), stuckPendingCancelled: 0, stuckProcessing: 0, speedupSent: 0, dropChecked: 0, dropFound: 0, refillSent: 0, partialRefundsPaid: 0, errors: [] }; state.autoSelf = report; const last = Date.parse(st.auto_self_last_at || '') || 0; if (Date.now() - last < 55 * 60 * 1000) { report.skipped = 'hourly'; return report; } await saveSetting(cfg, state, 'auto_self_last_at', new Date().toISOString()); const selfLog = parseJsonSetting(st.auto_self_log_api_key_data, {}); if (!selfLog.refills || typeof selfLog.refills !== 'object') selfLog.refills = {}; const cutoff12 = new Date(Date.now() - 12 * 3600 * 1000).toISOString(); try { const stuck = await sb(cfg, 'orders?status=in.(pending,processing)&created_at=lte.' + encodeURIComponent(cutoff12) + '&select=id,user_id,service_id,quantity,charge,status,provider_order_id,provider_error,created_at&order=created_at.asc&limit=100'); for (const o of stuck || []) { if (o.status === 'pending' && !o.provider_order_id && o.service_id !== 'child-panel' && !/provider balance zero|fund add hote hi/i.test(String(o.provider_error || ''))) { const claimed = await sb(cfg, 'orders?id=eq.' + o.id + '&status=eq.pending&provider_order_id=is.null', { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) }); if (claimed && claimed.length) { const ch = Number(o.charge || 0); if (ch > 0 && o.user_id) { const pr = await sb(cfg, 'profiles?id=eq.' + o.user_id + '&select=id,balance&limit=1'); if (pr && pr[0]) await sb(cfg, 'profiles?id=eq.' + o.user_id, { method: 'PATCH', body: JSON.stringify({ balance: Math.round((Number(pr[0].balance || 0) + ch) * 100) / 100 }) }); } report.stuckPendingCancelled++; await noteError(cfg, state, o.id, 'Auto self: order 12 ghante se zyada pending raha aur provider ko nahi gaya, is liye cancel karke Rs ' + ch + ' balance me auto refund ho gaya. Dobara order karein.'); } } else if (o.status === 'processing' && o.provider_order_id) { report.stuckProcessing++; try { const r = await requestSpeedup(cfg, state, o, 'auto-self-12h'); if (r && r.ok) report.speedupSent++; } catch (e) { report.errors.push('speedup #' + o.id + ': ' + e.message); } } } } catch (e) { report.errors.push('stuck: ' + e.message); } try { const parts = await sb(cfg, 'orders?status=eq.partial&select=id,user_id,quantity,charge,provider_error&order=id.asc&limit=200'); for (const o of parts || []) { const m = String(o.provider_error || '').match(/Rs ([0-9]+(?:\.[0-9]+)?) refund banta hai/); if (!m) continue; const amt = Math.round(parseFloat(m[1]) * 100) / 100; if (!(amt > 0) || !o.user_id) continue; const claimNote = 'Auto self: partial refund Rs ' + amt + ' de raha hai (duplicate guard).'; const claimed = await sb(cfg, 'orders?id=eq.' + o.id + '&status=eq.partial&provider_error=eq.' + encodeURIComponent(o.provider_error), { method: 'PATCH', body: JSON.stringify({ provider_error: claimNote }) }); if (!claimed || !claimed.length) continue; const pr = await sb(cfg, 'profiles?id=eq.' + o.user_id + '&select=id,balance&limit=1'); if (pr && pr[0]) { await sb(cfg, 'profiles?id=eq.' + o.user_id, { method: 'PATCH', body: JSON.stringify({ balance: Math.round((Number(pr[0].balance || 0) + amt) * 100) / 100 }) }); report.partialRefundsPaid++; await noteError(cfg, state, o.id, 'Auto self: partial order ka baaki Rs ' + amt + ' refund jo reh gaya tha, wo aap ke balance me auto refund ho gaya.'); } else { report.errors.push('partial refund profile nahi mili #' + o.id); } } } catch (e) { report.errors.push('partial: ' + e.message); } try { const since14 = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString(); const done = await sb(cfg, 'orders?status=eq.completed&provider_order_id=not.is.null&created_at=gte.' + encodeURIComponent(since14) + '&select=id,user_id,service_id,quantity,charge,status,provider_order_id,created_at&order=created_at.desc&limit=100'); for (const o of done || []) { try { let svcProvider = ''; const srows = await sb(cfg, 'services?id=eq.' + encodeURIComponent(o.service_id) + '&select=provider&limit=1'); if (srows && srows[0]) svcProvider = srows[0].provider || ''; const provider = await resolveProvider(cfg, state, svcProvider); if (!provider) continue; const data = await providerCall(cfg, { action: 'status', order: String(o.provider_order_id) }, provider); report.dropChecked++; const remains = Number(data && data.remains || 0); const next = mapProviderStatus(data && data.status, data && data.remains); if (!(remains > 0) && next === 'completed') continue; report.dropFound++; const prevRefill = Date.parse(selfLog.refills[String(o.id)] || '') || 0; let refilled = false; if (Date.now() - prevRefill > 24 * 3600 * 1000) { selfLog.refills[String(o.id)] = new Date().toISOString(); try { await providerCall(cfg, { action: 'refill', order: String(o.provider_order_id) }, provider); refilled = true; report.refillSent++; await noteError(cfg, state, o.id, 'Auto self: completed order par drop mila (remains ' + remains + '), provider ko refill request bhej di gayi hai.'); } catch (e) { report.errors.push('refill #' + o.id + ': ' + e.message); } } if (!refilled && next === 'partial') await refundPartialOrder(cfg, state, o, data, true); else if (!refilled && next === 'cancelled') await refundCancelledOrder(cfg, state, o); } catch (e) { report.errors.push('drop #' + o.id + ': ' + e.message); } } } catch (e) { report.errors.push('drop: ' + e.message); } try { await saveSetting(cfg, state, 'auto_self_log_api_key_data', JSON.stringify(selfLog)); await saveSetting(cfg, state, 'auto_self_report_api_key_data', JSON.stringify(report)); } catch (e) { log('Auto self report save fail:', e.message); } log('Auto self system:', JSON.stringify(report)); return report; } async function runOnce(env, forceTest) {try{await r48Cron(cfg)}catch(e){}
  const cfg = getConfig(env);
  const state = { errorColumnKnown: null, sentTotal: 0 };
  if (cfg.missing.length) {
    log('Env vars missing hain:', cfg.missing.join(', '));
    return { ok: false, missing: cfg.missing, sentTotal: 0 };
  }
  if (forceTest) { const at = await refreshProviderRatesDaily(cfg, state, true); return { ok: true, autotest: at || null }; } /* auto-test ALAG invocation me: warna Free plan subrequest limit (50) khatam ho jati hai aur delete fail hota hai */ await sendPendingOrders(cfg, state);
  try { await saveDispatchReport(cfg, state); } catch (e) { log('Dispatch report fail:', e.message); }
  await checkProcessingOrders(cfg, state);
  // Har ghante provider balance alert, rozana rates taaza (andar time check hai)
  try { await checkProviderBalancesHourly(cfg, state); } catch (e) { log('Provider balance hourly fail:', e.message); }
  /* service auto-test yahan NAHI: alag invocation (cron minute 7 har 6 ghante, ya /run?test=1) warna subrequest limit khatam */
  try { await weeklyBackupNote(cfg, state); } catch (e) { log('Backup note fail:', e.message); }
  try { await checkDepositReminders(cfg, state); } catch (e) { log('Deposit reminder fail:', e.message); }
  try { await sweepDuplicateDeposits(cfg, state); } catch (e) { log('Duplicate deposit sweep fail:', e.message); }
  try { await speedupProcessingHourly(cfg, state); } catch (e) { log('Auto speedup fail:', e.message); } try { await autoSelfSystem(cfg, state); } catch (e) { log('Auto self system fail:', e.message); }
  const d = state.dispatch || { pending: 0, attempted: 0, sent: 0, failed: 0 };
  return { ok: true, sentTotal: state.sentTotal, pending: d.pending,
    attempted: d.attempted, failed: d.failed, reminder: state.reminder || null, autoSelf: state.autoSelf || null, dupDeposits: state.dupDeposits || null, speedup: state.speedup || null, time: new Date().toISOString() };
}

// ---------- Provider API proxy (admin panel ke liye, CORS bypass) ----------
// Panel browser se provider API aksar CORS ki wajah se nahi khulti, is liye
// admin panel yahan POST JSON bhejta hai: {apiUrl, apiKey, action, ...extra}
// Worker provider ko form POST karke us ka JSON wapis kar deta hai.
// Mehfooz hudood: sirf https apiUrl, sirf services/balance/status/refill/
// cancel actions. 'add' (order) yahan se NAHI — order sirf cron bhejta hai.
const PROXY_ALLOWED_ACTIONS = ['services', 'balance', 'status', 'refill', 'cancel', 'speedup'];
const CORS_HEADERS = {
  'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Methods':'GET,POST,OPTIONS',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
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
      return proxyJson({ error: 'Provider ne sahi jawab nahi diya — API URL/key check karein' }, 502);
    }
    return proxyJson(data);
  } catch (e) {
    return proxyJson({ error: 'Provider tak pohanch nahi hui — kuch dair baad dobara try karein' }, 502);
  }
}


// ---------- Payment Gateways (Safepay / Easypaisa / JazzCash / PayFast) ----------
// Config Admin Panel > Gateways se settings key 'gateways_api_key_data' me
// save hoti hai (api_key naam ki wajah se sirf admin-read; worker service key
// se parhta hai, secret customer ko kabhi nahi jata).
//   POST /pay {gateway, amount, userId, email}
//     -> {redirectUrl} ya {action, fields} (hosted checkout form)
//   POST/GET /pay/return/<gateway>  customer wapis aata hai, verify + credit
//   POST /pay/webhook/safepay       Safepay server-to-server notification
// Payment se pehle deposits table me pending entry banti hai (txn_id = hamara
// reference). Callback par verify karke wahi entry approved + balance add
// hota hai. Duplicate callback par dobara balance NAHI milta (pending ->
// approved sirf ek dafa claim hota hai).
// NOTE: har gateway ke field naam/hash tareeqa un ke mashhoor standard
// integration ke mutabiq hai — merchant account banne par apne merchant
// dashboard ki integration guide se ek dafa confirm kar lein, khaas taur par
// Easypaisa hashed-request fields aur Safepay webhook signature.

const GATEWAY_LABELS = { safepay: 'Safepay', easypaisa: 'Easypaisa', jazzcash: 'JazzCash', payfast: 'PayFast' };
const SITE_URL = 'https://al-grow.pages.dev';

async function loadGateways(cfg) {
  try {
    const rows = await sb(cfg, 'settings?key=eq.gateways_api_key_data&select=value&limit=1');
    let raw = rows && rows[0] ? rows[0].value : null;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = null; } }
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  } catch (e) {
    log('Gateways settings parhna fail:', e.message);
    return {};
  }
}

function gatewayReady(gw, c) {
  if (!c || !c.enabled || !c.merchantId || !c.secretKey) return false;
  if ((gw === 'jazzcash' || gw === 'payfast') && !c.extra) return false;
  return true;
}

function makePayRef() {
  return 'AG' + Date.now().toString(36).toUpperCase() +
    Math.random().toString(36).slice(2, 6).toUpperCase();
}

function fmtDateTime(d) { // yyyyMMddHHmmss (JazzCash/Easypaisa format)
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

async function hmacSha256Hex(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// JazzCash secure hash: integritySalt + '&' + tamam pp_ values (key ki
// alphabetical tartib, khaali aur pp_SecureHash chor kar) '&' se jor kar
// HMAC-SHA256, uppercase hex.
async function jazzCashHash(salt, fields) {
  const vals = Object.keys(fields).sort()
    .filter((k) => k !== 'pp_SecureHash' && fields[k] !== '' && fields[k] != null)
    .map((k) => String(fields[k]));
  return (await hmacSha256Hex(salt, salt + '&' + vals.join('&'))).toUpperCase();
}

// --- MD5 (PayFast signature ke liye; WebCrypto me MD5 nahi hota) ---
function md5hex(input) {
  const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
             5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
             4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
             6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
  const bytes = [...new TextEncoder().encode(input)];
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 8; i++) bytes.push(Math.floor(bitLen / Math.pow(2, 8 * i)) % 256);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
  for (let off = 0; off < bytes.length; off += 64) {
    const M = [];
    for (let i = 0; i < 16; i++) {
      M[i] = (bytes[off + i * 4] | (bytes[off + i * 4 + 1] << 8) |
              (bytes[off + i * 4 + 2] << 16) | (bytes[off + i * 4 + 3] << 24)) >>> 0;
    }
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D; D = C; C = B;
      B = (B + rotl((A + F + K[i] + M[g]) >>> 0, S[i])) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0].map((n) =>
    [0, 8, 16, 24].map((s) => ((n >>> s) & 0xff).toString(16).padStart(2, '0')).join('')).join('');
}

// --- AES-128 ECB encrypt (Easypaisa merchantHashedReq ke liye) ---
// WebCrypto ECB nahi deta, is liye choti si pure-JS implementation.
const AES_SBOX = (() => {
  const p = new Uint8Array(256), q = new Uint8Array(256), s = new Uint8Array(256);
  let x = 1, y = 1;
  do {
    x = x ^ ((x << 1) & 0xff) ^ (x & 0x80 ? 0x1b : 0);
    y ^= (y << 1) & 0xff; y ^= (y << 2) & 0xff; y ^= (y << 4) & 0xff;
    y &= 0xff; if (y & 0x80) y ^= 0x09;
    p[x] = y; q[y] = x;
  } while (x !== 1);
  for (let i = 0; i < 256; i++) {
    let v = q[i];
    s[i] = (v ^ ((v << 1) | (v >>> 7)) ^ ((v << 2) | (v >>> 6)) ^
            ((v << 3) | (v >>> 5)) ^ ((v << 4) | (v >>> 4)) ^ 0x63) & 0xff;
  }
  s[0] = 0x63;
  return s;
})();
function aesEcbEncryptBase64(keyStr, plainStr) {
  const key = [...new TextEncoder().encode(keyStr)];
  const keyLen = key.length >= 32 ? 32 : key.length >= 24 ? 24 : 16;
  while (key.length < keyLen) key.push(0);
  const Nk = keyLen / 4, Nr = Nk + 6;
  const w = key.slice(0, keyLen);
  const RCON = [1,2,4,8,16,32,64,128,27,54,108,216,171,77];
  for (let i = Nk; i < 4 * (Nr + 1); i++) {
    let t = w.slice((i - 1) * 4, i * 4);
    if (i % Nk === 0) {
      t = [AES_SBOX[t[1]] ^ RCON[i / Nk - 1], AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]];
    } else if (Nk > 6 && i % Nk === 4) {
      t = t.map((b) => AES_SBOX[b]);
    }
    for (let j = 0; j < 4; j++) w.push(w[(i - Nk) * 4 + j] ^ t[j]);
  }
  const xtime = (a) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
  const mul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xtime(a); b >>= 1; } return r; };
  function encryptBlock(block) {
    let s = block.slice();
    const addRound = (r) => { for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i]; };
    addRound(0);
    for (let round = 1; round <= Nr; round++) {
      s = s.map((b) => AES_SBOX[b]);
      const t = new Array(16);
      for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) t[c * 4 + r] = s[((c + r) % 4) * 4 + r];
      s = t;
      if (round < Nr) {
        for (let c = 0; c < 4; c++) {
          const a = s.slice(c * 4, c * 4 + 4);
          s[c * 4]     = mul(a[0],2) ^ mul(a[1],3) ^ a[2] ^ a[3];
          s[c * 4 + 1] = a[0] ^ mul(a[1],2) ^ mul(a[2],3) ^ a[3];
          s[c * 4 + 2] = a[0] ^ a[1] ^ mul(a[2],2) ^ mul(a[3],3);
          s[c * 4 + 3] = mul(a[0],3) ^ a[1] ^ a[2] ^ mul(a[3],2);
        }
      }
      addRound(round);
    }
    return s;
  }
  const data = [...new TextEncoder().encode(plainStr)];
  const pad = 16 - (data.length % 16);
  for (let i = 0; i < pad; i++) data.push(pad);
  const out = [];
  for (let off = 0; off < data.length; off += 16) out.push(...encryptBlock(data.slice(off, off + 16)));
  let bin = '';
  out.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

// ---------- Deposit credit (duplicate guard ke saath) ----------
async function creditGatewayDeposit(cfg, ref, label, paidAmountRs) {
  const rows = await sb(cfg, 'deposits?txn_id=eq.' + encodeURIComponent(ref) + '&select=*&limit=1');
  const dep = rows && rows[0];
  if (!dep) { log(label, 'callback: deposit ref nahi mila:', ref); return false; }
  if (dep.status === 'approved') { log(label, 'duplicate callback, balance dobara nahi diya:', ref); return true; }
  if (paidAmountRs != null && Math.abs(Number(paidAmountRs) - Number(dep.amount)) > 0.01) {
    log(label, 'amount mismatch, credit nahi kiya. Ref:', ref, 'deposit:', dep.amount, 'paid:', paidAmountRs);
    return false;
  }
  // Sirf pending -> approved claim karne wala hi balance dega (race/duplicate guard)
  const claimed = await sb(cfg, 'deposits?id=eq.' + dep.id + '&status=eq.pending',
    { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });
  if (!claimed || !claimed.length) { log(label, 'deposit pehle hi process ho chuka:', ref); return true; }
  let credit = Number(dep.amount);
  try { // Deposit bonus % set ho to wo bhi add (Add Funds card ka wada)
    const s = await sb(cfg, 'settings?key=eq.deposit_bonus_percent&select=value&limit=1');
    const pct = parseFloat(s && s[0] && s[0].value) || 0;
    if (pct > 0) credit += Math.round(Number(dep.amount) * pct) / 100;
  } catch (e) { /* bonus na mile to asal amount phir bhi milega */ }
  const prof = await sb(cfg, 'profiles?id=eq.' + dep.user_id + '&select=id,balance&limit=1');
  if (!prof || !prof[0]) { log(label, 'profile nahi mila, deposit approved magar balance manual add karein:', ref); return false; }
  await sb(cfg, 'profiles?id=eq.' + dep.user_id,
    { method: 'PATCH', body: JSON.stringify({ balance: Number(prof[0].balance || 0) + credit }) });
  log(label, 'payment credit ho gaya. Ref:', ref, 'amount:', dep.amount, 'total credit:', credit);
  return true;
}

// ---------- POST /pay — payment session banao ----------
async function handlePay(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ error: 'Sirf POST allow hai' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ error: 'Server abhi set nahi hai' }, 500);
  let body;
  try { body = await request.json(); } catch (e) { return proxyJson({ error: 'JSON body ghalat hai' }, 400); }
  const gw = String(body.gateway || '').toLowerCase();
  const amount = Math.round(parseFloat(body.amount) * 100) / 100;
  const userId = String(body.userId || '');
  const email = String(body.email || '');
  if (!GATEWAY_LABELS[gw]) return proxyJson({ error: 'Gateway sahi nahi hai' }, 400);
  if (!amount || amount < 50 || amount > 500000) return proxyJson({ error: 'Amount Rs 50 se Rs 500,000 ke darmiyan rakhein' }, 400);
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return proxyJson({ error: 'Pehle Login karein' }, 400);

  const gateways = await loadGateways(cfg);
  const c = gateways[gw];
  if (!gatewayReady(gw, c)) {
    return proxyJson({ error: GATEWAY_LABELS[gw] + ' gateway abhi set nahi hai — manual number par payment karein ya admin se rabta karein' }, 400);
  }
  const prof = await sb(cfg, 'profiles?id=eq.' + userId + '&select=id&limit=1').catch(() => null);
  if (!prof || !prof[0]) return proxyJson({ error: 'Account nahi mila — dobara Login karein' }, 400);

  const ref = makePayRef();
  const origin = new URL(request.url).origin;
  const live = c.mode === 'live';
  // Pehle pending deposit entry — callback isi ref se pehchane ga
  await sb(cfg, 'deposits', { method: 'POST', body: JSON.stringify({
    user_id: userId, amount, method: GATEWAY_LABELS[gw] + ' (Online)', txn_id: ref, status: 'pending',
  }) });

  try {
    if (gw === 'safepay') {
      // Safepay checkout session: amount paisa (smallest unit) me jata hai.
      // Merchant dashboard se client id / secret aur field naam confirm karein.
      const apiBase = live ? 'https://api.getsafepay.com' : 'https://sandbox.api.getsafepay.com';
      const res = await fetch(apiBase + '/order/v1/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sfpy-merchant-secret': c.secretKey },
        body: JSON.stringify({
          client: c.merchantId,
          amount: Math.round(amount * 100),
          currency: 'PKR',
          environment: live ? 'production' : 'sandbox',
        }),
      });
      const data = await res.json().catch(() => null);
      const token = data && data.data && (data.data.token || data.data.tracker);
      if (!res.ok || !token) throw new Error('Safepay session nahi bana: ' + JSON.stringify(data).slice(0, 200));
      const checkout = apiBase + '/checkout/pay?env=' + (live ? 'production' : 'sandbox') +
        '&beacon=' + encodeURIComponent(token) + '&source=custom' +
        '&order_id=' + encodeURIComponent(ref) +
        '&redirect_url=' + encodeURIComponent(origin + '/pay/return/safepay?ref=' + ref) +
        '&cancel_url=' + encodeURIComponent(SITE_URL + '/?pay=failed#funds');
      return proxyJson({ ok: true, redirectUrl: checkout, ref });
    }

    if (gw === 'easypaisa') {
      // Easypaisa hosted checkout form. merchantHashedReq = tamam fields
      // (alphabetical key=value, '&' se jore) AES/ECB hash key se encrypt.
      // Exact field set merchant dashboard ki guide se confirm karein.
      const fields = {
        storeId: c.merchantId,
        amount: amount.toFixed(2),
        postBackURL: origin + '/pay/return/easypaisa',
        orderRefNum: ref,
        expiryDate: fmtDateTime(new Date(Date.now() + 60 * 60 * 1000)),
        autoRedirect: '1',
        paymentMethod: 'MA_PAYMENT_METHOD',
        emailAddress: email,
      };
      const hashString = Object.keys(fields).sort().map((k) => k + '=' + fields[k]).join('&');
      fields.merchantHashedReq = aesEcbEncryptBase64(c.secretKey, hashString);
      const action = live
        ? 'https://easypay.easypaisa.com.pk/easypay/Index.jsf'
        : 'https://easypaystg.easypaisa.com.pk/easypay/Index.jsf';
      return proxyJson({ ok: true, action, fields, ref });
    }

    if (gw === 'jazzcash') {
      const now = new Date();
      const fields = {
        pp_Version: '1.1',
        pp_TxnType: 'MWALLET',
        pp_Language: 'EN',
        pp_MerchantID: c.merchantId,
        pp_Password: c.extra,
        pp_TxnRefNo: ref,
        pp_Amount: String(Math.round(amount * 100)), // paisa
        pp_TxnCurrency: 'PKR',
        pp_TxnDateTime: fmtDateTime(now),
        pp_BillReference: 'AlGrowDeposit',
        pp_Description: 'Al-Grow balance deposit ' + ref,
        pp_TxnExpiryDateTime: fmtDateTime(new Date(now.getTime() + 60 * 60 * 1000)),
        pp_ReturnURL: origin + '/pay/return/jazzcash',
        ppmpf_1: email,
      };
      fields.pp_SecureHash = await jazzCashHash(c.secretKey, fields);
      const action = live
        ? 'https://payments.jazzcash.com.pk/CustomerPortal/transactionmanagement/merchantform/'
        : 'https://sandbox.jazzcash.com.pk/CustomerPortal/transactionmanagement/merchantform/';
      return proxyJson({ ok: true, action, fields, ref });
    }

    if (gw === 'payfast') {
      // PayFast: pehle access token, phir PostTransaction form.
      // SIGNATURE = MD5(merchant_id:merchant_name:txnamt:basket_id) —
      // merchant dashboard ki guide se confirm karein.
      const base = live ? 'https://ipg1.apps.net.pk' : 'https://ipguat.apps.net.pk';
      const tokenRes = await fetch(base + '/Ecommerce/api/Transaction/GetAccessToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          merchant_id: c.merchantId, secured_key: c.secretKey,
          basket_id: ref, amount: amount.toFixed(2), currency_code: 'PKR',
        }).toString(),
      });
      const tokenData = await tokenRes.json().catch(() => null);
      const token = tokenData && (tokenData.ACCESS_TOKEN || tokenData.access_token);
      if (!tokenRes.ok || !token) throw new Error('PayFast token nahi mila: ' + JSON.stringify(tokenData).slice(0, 200));
      const fields = {
        MERCHANT_ID: c.merchantId,
        MERCHANT_NAME: c.extra,
        TOKEN: token,
        PROCCODE: '00',
        TXNAMT: amount.toFixed(2),
        CUSTOMER_MOBILE_NO: '',
        CUSTOMER_EMAIL_ADDRESS: email,
        SIGNATURE: md5hex(c.merchantId + ':' + c.extra + ':' + amount.toFixed(2) + ':' + ref),
        VERSION: 'MERCHANT-CART-0.1',
        TXNDESC: 'Al-Grow balance deposit ' + ref,
        SUCCESS_URL: origin + '/pay/return/payfast',
        FAILURE_URL: origin + '/pay/return/payfast',
        BASKET_ID: ref,
        ORDER_DATE: new Date().toISOString().slice(0, 10),
        CHECKOUT_URL: origin + '/pay/return/payfast',
      };
      return proxyJson({ ok: true, action: base + '/Ecommerce/api/Transaction/PostTransaction', fields, ref });
    }
  } catch (e) {
    // Session na bane to pending entry rejected kar do taake admin confuse na ho
    await sb(cfg, 'deposits?txn_id=eq.' + encodeURIComponent(ref) + '&status=eq.pending',
      { method: 'PATCH', body: JSON.stringify({ status: 'rejected' }) }).catch(() => {});
    log(GATEWAY_LABELS[gw], 'session fail:', e.message);
    return proxyJson({ error: GATEWAY_LABELS[gw] + ' payment shuru nahi hui — thodi dair baad koshish karein ya manual number use karein' }, 502);
  }
  return proxyJson({ error: 'Gateway sahi nahi hai' }, 400);
}

// ---------- Callback / return — verify karke credit ----------
function payRedirect(ok) {
  return Response.redirect(SITE_URL + '/?pay=' + (ok ? 'success' : 'failed') + '#funds', 302);
}

async function readCallbackParams(request) {
  const url = new URL(request.url);
  const params = {};
  url.searchParams.forEach((v, k) => { params[k] = v; });
  if (request.method === 'POST') {
    const ct = request.headers.get('content-type') || '';
    try {
      if (ct.includes('application/json')) {
        Object.assign(params, await request.json());
      } else {
        const form = await request.formData();
        form.forEach((v, k) => { params[k] = String(v); });
      }
    } catch (e) { /* khaali body */ }
  }
  return params;
}

async function handlePayReturn(request, env, gw) {
  const cfg = getConfig(env);
  if (cfg.missing.length) return payRedirect(false);
  const p = await readCallbackParams(request);
  const gateways = await loadGateways(cfg);
  const c = gateways[gw] || {};
  try {
    if (gw === 'jazzcash') {
      const ref = p.pp_TxnRefNo || '';
      const expected = c.secretKey ? await jazzCashHash(c.secretKey, p) : '';
      const hashOk = expected && String(p.pp_SecureHash || '').toUpperCase() === expected;
      if (!hashOk) { log('JazzCash callback hash match nahi, credit nahi kiya:', ref); return payRedirect(false); }
      if (String(p.pp_ResponseCode) !== '000') return payRedirect(false);
      const ok = await creditGatewayDeposit(cfg, ref, 'JazzCash', parseFloat(p.pp_Amount) / 100);
      return payRedirect(ok);
    }
    if (gw === 'payfast') {
      const ref = p.basket_id || p.BASKET_ID || '';
      if (String(p.err_code) !== '000') return payRedirect(false);
      const paid = p.transaction_amount != null ? parseFloat(p.transaction_amount) : null;
      const ok = await creditGatewayDeposit(cfg, ref, 'PayFast', paid);
      return payRedirect(ok);
    }
    if (gw === 'easypaisa') {
      const ref = p.orderRefNum || p.orderRefNumber || '';
      const status = String(p.status || p.transactionStatus || p.responseCode || '').toUpperCase();
      // Easypaisa postBack par aksar sirf auth_token aata hai aur asal
      // verification transaction-inquiry API se hoti hai — merchant guide
      // se confirm karke yahan inquiry lagayen. Tab tak sirf wazeh success
      // status par credit hoga, andaze par nahi.
      if (['0000', 'SUCCESS', 'PAID', 'COMPLETED'].includes(status)) {
        const paid = p.amount != null ? parseFloat(p.amount) : null;
        const ok = await creditGatewayDeposit(cfg, ref, 'Easypaisa', paid);
        return payRedirect(ok);
      }
      log('Easypaisa callback par wazeh success status nahi mila (auth_token/inquiry confirm karein):', ref, status || '(status khaali)');
      return payRedirect(false);
    }
    if (gw === 'safepay') {
      // Asal credit Safepay webhook se hota hai; return sirf customer ko
      // wapis panel par lata hai (balance chand second me add ho jata hai).
      return payRedirect(true);
    }
  } catch (e) {
    log(GATEWAY_LABELS[gw] || gw, 'callback error:', e.message);
  }
  return payRedirect(false);
}

async function handleSafepayWebhook(request, env) {
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ error: 'not set' }, 500);
  const raw = await request.text();
  let data = {};
  try { data = JSON.parse(raw); } catch (e) { return proxyJson({ error: 'bad json' }, 400); }
  const gateways = await loadGateways(cfg);
  const c = gateways.safepay || {};
  // Signature: HMAC-SHA256(secret, raw body) hex, header x-sfpy-signature.
  // Merchant dashboard/webhook docs se exact tareeqa confirm karein.
  const sig = request.headers.get('x-sfpy-signature') || '';
  if (c.secretKey) {
    const expected = await hmacSha256Hex(c.secretKey, raw);
    if (!sig || sig.toLowerCase() !== expected) {
      log('Safepay webhook signature match nahi, credit nahi kiya');
      return proxyJson({ error: 'bad signature' }, 401);
    }
  }
  const d = data.data || data;
  const ref = d.order_id || (d.metadata && d.metadata.order_id) || '';
  const state = String(d.state || d.status || '').toUpperCase();
  const success = ['TRACKER_ENDED', 'SUCCESS', 'SUCCEEDED', 'PAID', 'COMPLETED'].includes(state) ||
    String(data.type || '').toLowerCase().includes('payment.succeeded');
  if (!ref || !success) {
    log('Safepay webhook: success state nahi, ignore. ref:', ref, 'state:', state);
    return proxyJson({ ok: true, ignored: true });
  }
  const paid = d.amount != null ? parseFloat(d.amount) / 100 : null; // paisa -> Rs
  const ok = await creditGatewayDeposit(cfg, ref, 'Safepay', paid);
  return proxyJson({ ok });
}


/* ===== ROUND 2: order track (bina login), customer review, haftawar
   backup reminder note ===== */
// Track/review par zyada koshish rokne ke liye sada in-memory limit
const trackAttempts = new Map();
function trackRateLimited(ip) {
  const now = Date.now();
  const arr = (trackAttempts.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  arr.push(now);
  trackAttempts.set(ip, arr);
  if (trackAttempts.size > 5000) trackAttempts.clear();
  return arr.length > 30;
}
// POST /track {orderId, key} — key wohi email ya wohi link jo order par
// diya tha. Sirf match hone par order dikhta hai, email/link wapis nahi
// bheja jata (privacy).
async function handleTrack(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (trackRateLimited(ip)) {
    return proxyJson({ ok: false, error: 'Bohat zyada koshish ho gayi — kuch dair baad dobara try karein' }, 429);
  }
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai' }, 500);
  let body;
  try { body = await request.json(); } catch (e) { return proxyJson({ ok: false, error: 'Ghalat data' }, 400); }
  const oid = parseInt(body.orderId);
  const key = String(body.key || '').trim();
  if (!oid || !key) return proxyJson({ ok: false, error: 'Order number aur email/link likhein' }, 400);
  const notFound = () => proxyJson({ ok: false, error: 'Order nahi mila — number ya email/link ghalat hai' }, 404);
  const rows = await sb(cfg, 'orders?id=eq.' + oid +
    '&select=id,user_id,service_name,service_id,link,quantity,charge,status,created_at&limit=1');
  if (!rows || !rows.length) return notFound();
  const o = rows[0];
  let match = false;
  if (key.includes('@')) {
    const prof = await sb(cfg, 'profiles?id=eq.' + o.user_id + '&select=email&limit=1');
    const email = prof && prof[0] ? String(prof[0].email || '') : '';
    match = email.toLowerCase() === key.toLowerCase();
  } else {
    match = String(o.link || '').trim().toLowerCase() === key.toLowerCase();
  }
  if (!match) return notFound();
  return proxyJson({ ok: true, order: {
    id: o.id, service_name: o.service_name || o.service_id, quantity: o.quantity,
    charge: o.charge, status: o.status, created_at: o.created_at,
  } });
}
// POST /review {orderId, stars, text} + Authorization: Bearer <user token>
// Sirf apne completed order par review; settings reviews_data me pending
// jata hai, admin approve kare to homepage par dikhta hai.
async function handleReview(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai' }, 500);
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return proxyJson({ ok: false, error: 'Pehle Login karein' }, 401);
  const userRes = await fetch(cfg.SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: cfg.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token },
  });
  if (!userRes.ok) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
  const user = await userRes.json();
  let body;
  try { body = await request.json(); } catch (e) { return proxyJson({ ok: false, error: 'Ghalat data' }, 400); }
  const oid = parseInt(body.orderId);
  const stars = Math.max(1, Math.min(5, parseInt(body.stars) || 0));
  const text = String(body.text || '').trim().slice(0, 500);
  if (!oid || !stars || !text) return proxyJson({ ok: false, error: 'Star aur review likhein' }, 400);
  const rows = await sb(cfg, 'orders?id=eq.' + oid + '&select=id,user_id,service_name,status&limit=1');
  if (!rows || !rows.length || rows[0].user_id !== user.id) {
    return proxyJson({ ok: false, error: 'Ye order aap ka nahi mila' }, 404);
  }
  if (String(rows[0].status).toLowerCase() !== 'completed') {
    return proxyJson({ ok: false, error: 'Review sirf mukammal (completed) order par de sakte hain' }, 400);
  }
  const st = await loadSettingsMap(cfg, {});
  let list = [];
  try { list = JSON.parse(st.reviews_data || '[]'); if (!Array.isArray(list)) list = []; } catch (e) { list = []; }
  if (list.some((r) => String(r.orderId) === String(oid))) {
    return proxyJson({ ok: false, error: 'Is order ka review pehle se diya hua hai' }, 400);
  }
  const fullName = (user.user_metadata && user.user_metadata.full_name) || '';
  const name = fullName ? String(fullName).split(' ')[0] : 'Customer';
  list.push({
    id: 'r' + Date.now(), orderId: oid, name: name, stars: stars, text: text,
    service: rows[0].service_name || '', status: 'pending', at: new Date().toISOString(),
  });
  await saveSetting(cfg, {}, 'reviews_data', JSON.stringify(list.slice(-300)));
  log('Naya review pending: order #' + oid + ', ' + stars + ' star');
  return proxyJson({ ok: true });
}

// POST /apikey + Authorization: Bearer <supabase user token>
// Database ke generate_api_key() function me gen_random_bytes missing tha
// (pgcrypto extension nahi), is liye key yahan worker me crypto se banti
// hai aur profiles.api_key service key se update hoti hai.
async function handleApiKey(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai — kuch dair baad dobara try karein' }, 500);
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return proxyJson({ ok: false, error: 'Pehle Login karein' }, 401);
  try {
    const userRes = await fetch(cfg.SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: cfg.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token },
    });
    if (!userRes.ok) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const user = await userRes.json();
    if (!user || !user.id) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const key = 'ag_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const rows = await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id), {
      method: 'PATCH',
      body: JSON.stringify({ api_key: key }),
    });
    if (!rows || !rows.length) {
      await sb(cfg, 'profiles', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ id: user.id, email: user.email || '', api_key: key }),
      });
    }
    log('API key generate ho gayi user:', user.id);
    return proxyJson({ ok: true, api_key: key, key: key });
  } catch (e) {
    log('API key error:', e.message);
    return proxyJson({ ok: false, error: 'API key nahi ban saki — kuch dair baad dobara try karein' }, 500);
  }
}


// POST /placeorder — place_order RPC database me ghayab ho to fallback rasta.
// Token verify, balance check + claim-guard deduct (purana balance match ho
// tabhi kata jata hai), order insert; insert fail ho to balance wapas.
async function handlePlaceOrder(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai — kuch dair baad dobara try karein' }, 500);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return proxyJson({ ok: false, error: 'Pehle Login karein' }, 401);
  let body;
  try { body = await request.json(); } catch (e) { return proxyJson({ ok: false, error: 'Data ghalat hai — dobara try karein' }, 400); }
  const charge = Number(body.p_charge), qty = parseInt(body.p_quantity, 10);
  if (!body.p_service_id || !body.p_link || !(charge > 0) || !(qty > 0)) {
    return proxyJson({ ok: false, error: 'Order ki maloomat theek nahi hai — dobara check karein' }, 400);
  }
  try {
    const userRes = await fetch(cfg.SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: cfg.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token },
    });
    if (!userRes.ok) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const user = await userRes.json();
    if (!user || !user.id) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const linkError = validateOrderLink(body.p_link, body.p_service_name); if (linkError) return proxyJson({ ok: false, wrong_link: true, error: 'Ghalat link: ' + linkError }, 400); const activeDup = activeLinkBlocker(await fetchActiveOrders(cfg), { id: 0, link: body.p_link }); if (activeDup) return proxyJson({ ok: false, duplicate_link: true, error: 'Is link par Order #' + activeDup.id + ' pehle se active hai — pehla order mukammal hone tak dusra order nahi lag sakta.' }, 409); let deducted = null;
    for (let attempt = 0; attempt < 3 && deducted === null; attempt++) {
      const rows = await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id) + '&select=id,balance,blocked&limit=1');
      const prof = rows && rows[0];
      if (!prof) return proxyJson({ ok: false, error: 'Account nahi mila — dobara login karein' }, 400);
      if (prof.blocked) return proxyJson({ ok: false, error: 'Aap ka account band hai — support se rabta karein' }, 403);
      const bal = Number(prof.balance || 0);
      if (bal < charge) return proxyJson({ ok: false, error: 'Balance kam hai — pehle Add Funds karein' }, 400);
      const newBal = Math.round((bal - charge) * 100) / 100;
      const upd = await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id) + '&balance=eq.' + bal, {
        method: 'PATCH', body: JSON.stringify({ balance: newBal }),
      });
      if (upd && upd.length) deducted = { from: bal, to: newBal };
    }
    if (deducted === null) return proxyJson({ ok: false, error: 'Order nahi ho saka — kuch dair baad dobara try karein' }, 409);
    try {
      const ins = await sb(cfg, 'orders', {
        method: 'POST',
        body: JSON.stringify({
          user_id: user.id, service_id: String(body.p_service_id),
          service_name: String(body.p_service_name || ''), link: String(body.p_link),
          quantity: qty, charge: charge, status: 'pending',
        }),
      });
      const order = Array.isArray(ins) ? ins[0] : ins;
      log('Fallback order place ho gaya:', order && order.id, 'user:', user.id);
      return proxyJson({ ok: true, order: order });
    } catch (e) {
      log('Fallback order insert fail, balance wapas:', e.message);
      try {
        await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id) + '&balance=eq.' + deducted.to, {
          method: 'PATCH', body: JSON.stringify({ balance: deducted.from }),
        });
      } catch (e2) { log('Balance wapas karna fail:', e2.message); }
      return proxyJson({ ok: false, error: 'Order nahi ho saka — balance wapas kar diya hai, kuch dair baad dobara try karein' }, 500);
    }
  } catch (e) {
    log('PlaceOrder fallback error:', e.message);
    return proxyJson({ ok: false, error: 'Order nahi ho saka — kuch dair baad dobara try karein' }, 500);
  }
}


// ---------- Naya user deposit reminder email (1 ghanta, sirf ek dafa) ----------
// Free email raste (dono Admin Settings se, key Faisal khud dalega):
//  - Brevo: free 300 email/roz, sender email verify karna hota hai.
//  - Resend: free 100 email/roz / 3000 mahina, apna domain verify lazmi
//    (bina domain sirf apni account email par test jata hai).
// Config settings key 'email_api_key_data' me hai (api_key naam = admin-read
// only, customer ko key kabhi nahi dikhti). Key na ho to email skip hota hai
// aur dedupe record NAHI banta — key dalte hi eligible users ko chala jayega.
// Duplicate rok: 'deposit_reminder_sent_api_key_data' me har user ka record,
// bhejne se PEHLE claim likha jata hai taake do cron run ek saath na bhej dein.
function parseJsonSetting(raw, fallback) {
  if (raw && typeof raw === 'object') return raw;
  try { const v = JSON.parse(raw || ''); return (v && typeof v === 'object') ? v : fallback; }
  catch (e) { return fallback; }
}
function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function emailConfig(st) {
  const c = parseJsonSetting(st.email_api_key_data, {});
  return {
    provider: String(c.provider || 'brevo').toLowerCase() === 'resend' ? 'resend' : 'brevo',
    apiKey: String(c.apiKey || c.api_key || '').trim(),
    fromEmail: String(c.fromEmail || c.from_email || '').trim(),
    fromName: String(c.fromName || c.from_name || st.site_name || 'Al-Grow').trim() || 'Al-Grow',
  };
}
function welcomeOfferText(st) {
  const bonus = parseFloat(st.deposit_bonus_percent) || 0;
  if (bonus > 0) return 'Deposit par ' + bonus + '% welcome bonus bhi milega — masalan Rs 1,000 deposit par Rs ' +
    Math.round(1000 * bonus / 100).toLocaleString('en-PK') + ' extra balance.';
  if (featOnW(st, 'feat_welcome_coupon')) {
    const pct = parseFloat(st.welcome_coupon_percent);
    return 'Aap ke pehle order par WELCOME10 se ' + (isFinite(pct) ? pct : 10) +
      '% welcome discount khud lag jayega — coupon likhne ki zaroorat nahi.';
  }
  return 'Pehla deposit karke aap foran order shuru kar sakte hain.';
}
function reminderEmail(st, userEmail) {
  const site = String(st.site_name || 'Al-Grow').trim() || 'Al-Grow';
  const wa = String(st.support_whatsapp || '').replace(/[^0-9]/g, '') || '923147268430';
  const offer = welcomeOfferText(st);
  const subject = site + ' — aap ka welcome offer abhi baaki hai 🎁';
  const text = [
    'Assalamualaikum!',
    '',
    'Aap ne ' + site + ' par account banaya, bohat shukriya. Fikar na karein, aap ka account bilkul mehfooz hai — bas abhi tak aap ne koi deposit nahi kiya, is liye order shuru nahi ho saka.',
    '',
    offer,
    '',
    'Jaldi deposit karke welcome offer hasil karein: ' + SITE_URL + '/#funds',
    '',
    'Koi sawaal ya masla ho to panel par AI Support chat se pooch lein (' + SITE_URL + '/#aisupport) ya WhatsApp par rabta karein: https://wa.me/' + wa,
    '',
    'Hum aap ki madad ke liye hazir hain.',
    '— Team ' + site,
  ].join('\n');
  const html = '<div style="font-family:Arial,sans-serif;line-height:1.7;color:#111827;max-width:560px;margin:auto;padding:24px">' +
    '<h2 style="color:#ea580c;margin:0 0 12px">Assalamualaikum! 👋</h2>' +
    '<p>Aap ne <b>' + escHtml(site) + '</b> par account banaya, bohat shukriya. <b>Fikar na karein, aap ka account bilkul mehfooz hai</b> — bas abhi tak aap ne koi deposit nahi kiya, is liye order shuru nahi ho saka.</p>' +
    '<p style="background:#fff7ed;border:1px dashed #f97316;border-radius:12px;padding:14px">🎁 <b>' + escHtml(offer) + '</b></p>' +
    '<p><a href="' + SITE_URL + '/#funds" style="display:inline-block;background:#f97316;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">💰 Deposit Karein aur Welcome Offer Lein</a></p>' +
    '<p>Koi sawaal ya masla ho to panel par <a href="' + SITE_URL + '/#aisupport">🤖 AI Support chat</a> se pooch lein ya ' +
    '<a href="https://wa.me/' + wa + '">WhatsApp par rabta karein</a>. Hum aap ki madad ke liye hazir hain.</p>' +
    '<p style="color:#6b7280">— Team ' + escHtml(site) + '</p></div>';
  return { subject, text, html };
}
async function sendEmail(st, to, subject, html, text) {
  const c = emailConfig(st);
  if (!c.apiKey || !c.fromEmail) throw new Error('Email set nahi hai — Admin Settings me provider, from email aur API key dalen');
  if (c.provider === 'resend') {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + c.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: c.fromName + ' <' + c.fromEmail + '>', to: [to], subject, html, text }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error('Resend email fail (HTTP ' + res.status + '): ' +
      String((data && (data.message || data.name)) || 'domain/from email check karein').slice(0, 200));
    return data && data.id;
  }
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': c.apiKey, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: c.fromName, email: c.fromEmail },
      to: [{ email: to }], subject, htmlContent: html, textContent: text,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error('Brevo email fail (HTTP ' + res.status + '): ' +
    String((data && (data.message || data.code)) || 'sender verify / API key check karein').slice(0, 200));
  return data && data.messageId;
}
async function checkDepositReminders(cfg, state) {
  const st = await loadSettingsMap(cfg, state);
  const report = { at: new Date().toISOString(), eligible: 0, sent: 0, failed: 0, skippedDeposit: 0, waitingKey: false };
  state.reminder = report;
  if (!featOnW(st, 'feat_deposit_reminder')) return report;
  const delayH = Math.min(72, Math.max(0.25, parseFloat(st.deposit_reminder_delay_hours) || 1));
  const now = Date.now();
  const dueBefore = new Date(now - delayH * 3600 * 1000).toISOString();
  const windowFrom = new Date(now - 72 * 3600 * 1000).toISOString(); // purane users ko achanak email na jaye
  const sentMap = parseJsonSetting(st.deposit_reminder_sent_api_key_data, {});
  Object.keys(sentMap).forEach((k) => {
    const t = Date.parse((sentMap[k] && sentMap[k].at) || '') || 0;
    if (now - t > 30 * 24 * 3600 * 1000) delete sentMap[k];
  });
  const users = await sb(cfg, 'profiles?created_at=lte.' + encodeURIComponent(dueBefore) +
    '&created_at=gte.' + encodeURIComponent(windowFrom) +
    '&select=id,email,balance,is_admin,blocked,created_at&order=created_at.asc&limit=100');
  const c = emailConfig(st);
  let mapDirty = false;
  for (const u of users || []) {
    if (report.sent + report.failed >= 20) break; // ek run me zyada se zyada 20
    if (!u.email || u.is_admin || u.blocked || Number(u.balance || 0) > 0) continue;
    const prev = sentMap[u.id];
    if (prev) {
      if (prev.status === 'sent' || prev.status === 'deposit') continue;
      if (prev.status === 'sending' && now - (Date.parse(prev.at) || 0) < 10 * 60 * 1000) continue;
      if (prev.status === 'failed' && Number(prev.attempts || 0) >= 3) continue;
    }
    const deps = await sb(cfg, 'deposits?user_id=eq.' + encodeURIComponent(u.id) + '&select=id&limit=1');
    if (deps && deps.length) {
      sentMap[u.id] = { status: 'deposit', at: new Date().toISOString() };
      mapDirty = true; report.skippedDeposit++; continue;
    }
    report.eligible++;
    if (!c.apiKey || !c.fromEmail) { report.waitingKey = true; continue; }
    const attempts = Number((prev && prev.attempts) || 0) + 1;
    sentMap[u.id] = { status: 'sending', at: new Date().toISOString(), attempts };
    await saveSetting(cfg, state, 'deposit_reminder_sent_api_key_data', JSON.stringify(sentMap)); // claim pehle
    mapDirty = false;
    try {
      const mail = reminderEmail(st, u.email);
      await sendEmail(st, u.email, mail.subject, mail.html, mail.text);
      sentMap[u.id] = { status: 'sent', at: new Date().toISOString(), attempts };
      report.sent++;
      log('Deposit reminder email gaya:', u.email);
    } catch (e) {
      sentMap[u.id] = { status: 'failed', at: new Date().toISOString(), attempts, error: String(e.message).slice(0, 200) };
      report.failed++;
      log('Deposit reminder email fail:', u.email, e.message);
    }
    await saveSetting(cfg, state, 'deposit_reminder_sent_api_key_data', JSON.stringify(sentMap));
  }
  if (mapDirty) {
    try { await saveSetting(cfg, state, 'deposit_reminder_sent_api_key_data', JSON.stringify(sentMap)); }
    catch (e) { log('Reminder record save fail:', e.message); }
  }
  const prevReport = parseJsonSetting(st.deposit_reminder_report_api_key_data, {});
  if (report.eligible || report.sent || report.failed ||
      now - (Date.parse(prevReport.at || '') || 0) > 3600 * 1000) {
    try { await saveSetting(cfg, state, 'deposit_reminder_report_api_key_data', JSON.stringify(report)); }
    catch (e) { log('Reminder report save fail:', e.message); }
  }
  if (report.eligible || report.sent || report.failed)
    log('Deposit reminders:', JSON.stringify(report));
  return report;
}
// POST /testemail (sirf admin login token) — settings save karke test bhejo
async function handleTestEmail(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai' }, 500);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return proxyJson({ ok: false, error: 'Pehle admin Login karein' }, 401);
  try {
    const userRes = await fetch(cfg.SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: cfg.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token },
    });
    if (!userRes.ok) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const user = await userRes.json();
    const prof = await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id) + '&select=is_admin,email&limit=1');
    const isAdmin = (prof && prof[0] && prof[0].is_admin) ||
      String(user.email || '').toLowerCase() === 'khurshidfaisal76@gmail.com';
    if (!isAdmin) return proxyJson({ ok: false, error: 'Ye sirf admin ke liye hai' }, 403);
    let body = {};
    try { body = await request.json(); } catch (e) { /* khaali body theek hai */ }
    const to = String(body.to || user.email || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return proxyJson({ ok: false, error: 'Test email ka address sahi likhein' }, 400);
    const st = await loadSettingsMap(cfg, {});
    const mail = reminderEmail(st, to);
    await sendEmail(st, to, '[Test] ' + mail.subject, mail.html, mail.text);
    log('Test reminder email gaya:', to);
    return proxyJson({ ok: true, to });
  } catch (e) {
    log('Test email fail:', e.message);
    return proxyJson({ ok: false, error: String(e.message).slice(0, 300) }, 502);
  }
}


// ---------- Duplicate Transaction ID guard ----------
// Ek Transaction ID sirf EK dafa balance de sakta hai. Dusri request
// (chahe wohi customer ho ya koi aur) auto-reject + warning. Rejected
// record duplicate nahi rokta (pehli request reject hui ho to sahi
// dobara bhejna jaiz hai); pending/approved record rokta hai.
const DUP_TXN_WARNING = '🚨 Ye Transaction ID pehle istemal ho chuka hai — dusri deposit request auto-reject kar di gayi hai. Ek hi Transaction ID se dobara balance lene (doubling) ki koshish par account block ho sakta hai aur balance bhi zaya ho sakta hai. Agar ye ghalti se hua hai to sahi nayi Transaction ID dein, warna support se rabta karein.';
function normTxnId(v) {
  return String(v || '').split(/[|•]/)[0].toLowerCase().replace(/[^a-z0-9]/g, '');
}
async function fetchAllDeposits(cfg) {
  const all = [];
  for (let off = 0; off < 10000; off += 1000) {
    const rows = await sb(cfg, 'deposits?select=id,user_id,amount,method,txn_id,status,created_at&order=id.asc&limit=1000&offset=' + off);
    if (!rows || !rows.length) break;
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  return all;
}
function findDupDeposit(deposits, norm, excludeId) {
  if (!norm) return null; // STRICT: koi bhi duplicate transaction ID dobara nahi chalegi
  return deposits.find(d => d.id !== excludeId &&
    // STRICT: pending/approved/rejected, har purana record duplicate rokega
    normTxnId(d.txn_id) === norm) || null;
}
async function handleDepositSubmit(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return proxyJson({ ok: false, error: 'POST karein' }, 405);
  const cfg = getConfig(env);
  if (cfg.missing.length) return proxyJson({ ok: false, error: 'Server set nahi hai — kuch dair baad dobara try karein' }, 500);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return proxyJson({ ok: false, error: 'Pehle Login karein' }, 401);
  let body;
  try { body = await request.json(); } catch (e) { return proxyJson({ ok: false, error: 'Data ghalat hai — dobara try karein' }, 400); }
  const amt = Number(body.amount);
  const trx = String(body.txn_id || '').trim().slice(0, 120);
  const method = String(body.method || '').trim().slice(0, 40) || 'Manual';
  const shot = String(body.screenshot || '').trim().slice(0, 500);
  if (!(amt > 0) || amt > 10000000) return proxyJson({ ok: false, error: 'Amount sahi likhein' }, 400);
  if (!trx) return proxyJson({ ok: false, error: 'Transaction ID likhein' }, 400);
  if (shot && !/^https?:\/\//i.test(shot)) return proxyJson({ ok: false, error: 'Screenshot ka link sahi dein (https:// se shuru ho)' }, 400);
  try {
    const userRes = await fetch(cfg.SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: cfg.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token },
    });
    if (!userRes.ok) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const user = await userRes.json();
    if (!user || !user.id) return proxyJson({ ok: false, error: 'Login khatam ho gaya — dobara login karein' }, 401);
    const profRows = await sb(cfg, 'profiles?id=eq.' + encodeURIComponent(user.id) + '&select=id,blocked&limit=1');
    if (profRows && profRows[0] && profRows[0].blocked)
      return proxyJson({ ok: false, error: 'Aap ka account band hai — support se rabta karein' }, 403);
    const deposits = await fetchAllDeposits(cfg);
    const dup = findDupDeposit(deposits, normTxnId(trx), null);
    const txnStored = trx + (shot ? ' | Screenshot: ' + shot : '');
    if (dup) {
      const ins = await sb(cfg, 'deposits', { method: 'POST', body: JSON.stringify({
        user_id: user.id, amount: amt, method,
        txn_id: txnStored + ' • 🚨 Auto-reject: duplicate Transaction ID (pehle Deposit #' + dup.id + ')',
        status: 'rejected',
      }) });
      const dep = Array.isArray(ins) ? ins[0] : ins;
      log('Duplicate txn auto-reject, naya deposit:', dep && dep.id, 'pehla:', dup.id);
      return proxyJson({ ok: false, duplicate: true, deposit_id: dep && dep.id, warning: DUP_TXN_WARNING });
    }
    const ins = await sb(cfg, 'deposits', { method: 'POST', body: JSON.stringify({
      user_id: user.id, amount: amt, method, txn_id: txnStored, status: 'pending',
    }) });
    const dep = Array.isArray(ins) ? ins[0] : ins;
    return proxyJson({ ok: true, deposit_id: dep && dep.id });
  } catch (e) {
    log('Deposit submit error:', e.message);
    return proxyJson({ ok: false, error: 'Deposit submit nahi ho saka — kuch dair baad dobara try karein' }, 500);
  }
}
// Cron sweep: jo duplicate kisi raste se pending reh gaya (purana record,
// worker band tha, race) wo har minute auto-reject. Approved duplicate
// khud balance nahi kaat-ta — admin report me aata hai taake Faisal
// khud faisla kare (manual credit bhi ho sakta hai).
async function sweepDuplicateDeposits(cfg, state) {
  const deposits = await fetchAllDeposits(cfg);
  const seen = new Map();
  let rejected = 0;
  const approvedDups = [];
  for (const d of deposits) {
    const norm = normTxnId(d.txn_id);
    if (!norm) continue; // STRICT: chhoti ID bhi duplicate ho to block
    // STRICT: rejected record bhi pehla record hai, usi ID par naya pending auto-reject hoga
    const first = seen.get(norm);
    if (!first) { seen.set(norm, d); continue; }
    if (d.status === 'pending') {
      const note = String(d.txn_id || '') + ' • 🚨 Auto-reject: duplicate Transaction ID (pehle Deposit #' + first.id + ')';
      const upd = await sb(cfg, 'deposits?id=eq.' + d.id + '&status=eq.pending', {
        method: 'PATCH', body: JSON.stringify({ status: 'rejected', txn_id: note }),
      });
      if (upd && upd.length) { rejected++; log('Sweep duplicate auto-reject deposit:', d.id, 'pehla:', first.id); }
    } else if (d.status === 'approved') { approvedDups.push({ id: d.id, first_id: first.id, amount: d.amount, user_id: d.user_id });
    }
  }
  state.dupDeposits = { rejected, approvedDups: approvedDups.length };
  try {
    await saveSetting(cfg, state, 'duplicate_deposit_report_api_key_data', JSON.stringify({
      at: new Date().toISOString(), rejected_now: rejected, approved_duplicates: approvedDups.slice(0, 20),
    }));
  } catch (e) { log('Duplicate report save fail:', e.message); }
}

// Hafte me ek dafa backup reminder note settings me likho — admin
// dashboard is se alert dikhata hai agar backup purana ho.
async function weeklyBackupNote(cfg, state) {
  const st = await loadSettingsMap(cfg, state);
  const last = Date.parse(st.backup_weekly_note_at || '') || 0;
  if (Date.now() - last < 7 * 24 * 60 * 60 * 1000) return;
  await saveSetting(cfg, state, 'backup_weekly_note_at', new Date().toISOString());
  const lastBackup = st.backup_last_at || 'kabhi nahi';
  log('Haftawar backup reminder note likh diya — aakhri backup:', lastBackup);
}

export default {
  // Cron trigger — har minute
  async scheduled(event, env, ctx) {
    const nowD = new Date(); const isAutoTestMinute = nowD.getUTCMinutes() === 7 && nowD.getUTCHours() % 6 === 0; ctx.waitUntil(runOnce(env, isAutoTestMinute).catch((e) => log('Scheduled error:', e.message))); /* har 6 ghante auto-test apni alag invocation me */
  },

  // Health check / manual test — browser me worker URL kholen
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/proxy') {
      return handleProxy(request);
    }
    if (url.pathname === '/track') {
      return handleTrack(request, env);
    }
    if (url.pathname === '/review') {
      return handleReview(request, env);
    }
    if (url.pathname === '/speedup') {
      return handleSpeedup(request, env);
    }
    if (url.pathname === '/placeorder') {
      return handlePlaceOrder(request, env);
    }
if(['/rules-info','/rules-action','/admin-rules','/catalogue-cleanup'].includes(url.pathname))return r48Handle(request,env,url.pathname).catch(e=>r48Json({ok:false,error:String(e&&e.message||e)},500));
    if (url.pathname === '/depositsubmit') {
      return handleDepositSubmit(request, env);
    }
    if (url.pathname === '/testemail') {
      return handleTestEmail(request, env);
    }
    if (url.pathname === '/apikey') {
      return handleApiKey(request, env);
    }
    if (url.pathname === '/pay') {
      return handlePay(request, env);
    }
    if (url.pathname === '/pay/webhook/safepay') {
      return handleSafepayWebhook(request, env);
    }
    if (url.pathname.startsWith('/pay/return/')) {
      const gw = url.pathname.split('/')[3] || '';
      if (GATEWAY_LABELS[gw]) return handlePayReturn(request, env, gw);
      return new Response('Not found', { status: 404 });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      const cfg = getConfig(env);
      return Response.json({
        ok: !cfg.missing.length,
        service: 'al-grow-worker',
        provider: cfg.PROVIDER_API_URL ? new URL(cfg.PROVIDER_API_URL).host : 'multi-provider (Admin Panel settings)',
        missing: cfg.missing,
        time: new Date().toISOString(),
      });
    }
    if (url.pathname === '/run') {
      // Manual ek dafa chalao (test ke liye)
      try {
        const result = await runOnce(env, url.searchParams.get('test') === '1'); /* /run?test=1 = foran service auto-test + dead delete */
        return Response.json(result);
      } catch (e) {
        return Response.json({ ok: false, error: 'Kaam nahi ho saka — kuch dair baad dobara try karein' }, { status: 500 });
      }
    }
    return new Response('Not found', { status: 404 });
  },
};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const _upd=[],_del=[];const _upd=[],_del=[];const _upd=[],_del=[];const _upd=[],_del=[];const _upd=[],_del=[];const _upd=[],_del=[];const patch=async(s,b)=>{_upd.push({...s,...b});return true};const del=async s=>{_del.push(s.id);return true};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost};if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};
// RULES48_START Faisal rules except 10 and 38 (intentionally not implemented)
function r48Json(o,s){return new Response(JSON.stringify(o),{status:s||200,headers:{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Allow-Methods':'GET,POST,OPTIONS'}})}
function r48Num(v,d){const n=Number(v);return Number.isFinite(n)?n:(d||0)}
function r48Parse(v,d){try{const x=typeof v==='string'?JSON.parse(v):v;return x==null?d:x}catch(e){return d}}
async function r48Auth(cfg,req,body){const tok=(body&&body.access_token)||((req.headers.get('Authorization')||'').replace(/^Bearer\s+/i,''));if(!tok)return null;try{const r=await fetch(cfg.SUPABASE_URL+'/auth/v1/user',{headers:{apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+tok}});if(!r.ok)return null;const u=await r.json();return u&&u.id?u:null}catch(e){return null}}
async function r48IsAdmin(cfg,user){if(!user)return false;if((user.email||'').toLowerCase()==='khurshidfaisal76@gmail.com')return true;try{const p=await sb(cfg,'profiles?id=eq.'+user.id+'&select=*');const x=p&&p[0];return !!(x&&(x.is_admin||x.role==='admin'))}catch(e){return false}}
function r48Kind(s){const t=((s&&s.category||'')+' '+(s&&s.name||'')).toLowerCase();const platform=/tiktok/.test(t)?'tiktok':/instagram/.test(t)?'instagram':/youtube/.test(t)?'youtube':/facebook/.test(t)?'facebook':/telegram/.test(t)?'telegram':/whatsapp/.test(t)?'whatsapp':/twitter|\bx\b/.test(t)?'x':'other';const type=/follower/.test(t)?'followers':/subscriber/.test(t)?'subscribers':/member/.test(t)?'members':/like/.test(t)?'likes':/comment/.test(t)?'comments':/share/.test(t)?'shares':/view/.test(t)?'views':/watch/.test(t)?'watch':'other';const target=/live/.test(t)?'live':/(post|video|reel|short|photo)/.test(t)&&!/(follower|subscriber|member)/.test(t)?'post':'profile';return{platform,type,target}}
function r48Refill(s){const t=((s&&s.name||'')+' '+(s&&s.description||'')).toLowerCase();if(/no refill|no-refill|non refill/.test(t))return 0;if(s&&(s.refill===true||s.refill===1||s.refill==='1'))return 1;return /(refill|lifetime|guarantee|30 day|60 day|90 day)/.test(t)?1:0}
function r48Cost(s,qty){const rate=r48Num(s.provider_rate_per_1000||s.provider_price_per_1000||s.cost_per_1000||s.rate_per_1000,0);if(rate>0)return rate*qty/1000;const p=r48Num(s.price_per_1000,0);return p>0?p*qty/1000*0.7:Infinity}
function r48AvgMin(s){const t=String(s.average_time||s.avg_time||'').toLowerCase();const n=r48Num((t.match(/[0-9.]+/)||[])[0],0);if(!n)return 9999;return /day/.test(t)?n*1440:/hour|hr/.test(t)?n*60:n}
function r48RouteDecision(input){const o=input.order,orig=input.original,settings=input.settings||{};if(settings.routing_enabled===false||settings.routing_enabled==='0')return{action:'pending',reason:'routing disabled by admin'};if(o.provider_order_id)return{action:'none',reason:'provider order already accepted; never re-route'};const note=String(input.primaryError||o.provider_error||'').toLowerCase();if(/(timeout|timed out|unknown|network|fetch failed|abort|socket|econnreset)/.test(note)&&!/(insufficient|balance|reject|invalid|down|unavailable|not enough)/.test(note))return{action:'check_primary',reason:'unknown/timeout response: check primary status before any backup order to avoid duplicate charge'};const ok=input.candidates||[];const scored=[];for(const c of ok){const k1=r48Kind(orig),k2=r48Kind(c);if(c.provider===orig.provider||c.is_active===false)continue;if(k1.platform!==k2.platform||k1.type!==k2.type||k1.target!==k2.target)continue;if(r48Num(c.min_quantity,0)>o.quantity||r48Num(c.max_quantity,1e12)<o.quantity)continue;if(r48Refill(orig)&&!r48Refill(c))continue;const st=(input.stats||{})[c.id]||{};const bad=r48Num(st.badRate,0),drop=r48Num(st.dropRate,0);if(bad>=0.5&&r48Num(st.total,0)>=8)continue;const cost=r48Cost(c,o.quantity);const marginFloor=r48Num(settings.margin_floor_pct,5);const maxCost=r48Num(o.charge,0)*(1-marginFloor/100);if(!(cost<=maxCost))continue;const bal=(input.providerBalances||{})[c.provider];if(bal!=null&&r48Num(bal,0)<cost)continue;const noDrop=/no drop|non-drop|nondrop/.test(((c.name||'')+' '+(c.description||'')).toLowerCase())?1:0;let score=r48Refill(c)*1000+noDrop*300-bad*500-drop*400-Math.min(r48AvgMin(c),10080)/20-r48Num(st.healthPenalty,0);if(settings.routing_preference==='cost')score-=cost*2;else score-=cost*0.05;scored.push({service:c,score:Math.round(score*100)/100,cost:Math.round(cost*100)/100,margin:Math.round((r48Num(o.charge,0)-cost)*100)/100})}
scored.sort((a,b)=>b.score-a.score);if(!scored.length)return{action:'pending',reason:'no equivalent backup with equal/better quality, sufficient balance and safe margin; pending + admin alert'};return{action:'route',reason:'primary unavailable/rejected/insufficient; quality-first equivalent backup selected',choice:scored[0],alternatives:scored.slice(1,4)}}
async function r48Alert(cfg,settings,msg){try{const key='admin_alerts_api_key_data';const arr=r48Parse(settings[key],[]);arr.unshift({at:new Date().toISOString(),msg});await saveSetting(cfg,{},key,JSON.stringify(arr.slice(0,100)));const url=settings.whatsapp_api_url,num=settings.whatsapp_number,api=settings.whatsapp_api_key;if(url&&num&&api){await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+api},body:JSON.stringify({to:num,number:num,message:msg,text:msg})}).catch(()=>{})}}catch(e){}}
async function r48Handle(req,env,path){const cfg=getConfig(env);let body={};try{body=await req.json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);const settings=await loadSettingsMap(cfg,{}).catch(()=>({}));
if(path==='/rules-info'){const orders=await sb(cfg,'orders?user_id=eq.'+user.id+'&select=*&order=created_at.desc&limit=100').catch(()=>[]);const services=await sb(cfg,'services?select=*').catch(()=>[]);const sm={};(services||[]).forEach(s=>sm[s.id]=s);const blocked=r48Parse(settings.deposit_blocked_users_api_key_data,[]);const out=(orders||[]).map(o=>{const s=sm[o.service_id]||{};const note=String(o.provider_error||'');const rem=(note.match(/remains[:= ]+([0-9]+)/i)||[])[1];const start=(note.match(/start[:= ]+([0-9]+)/i)||[])[1];const ageDays=(Date.now()-new Date(o.created_at).getTime())/864e5;return{id:o.id,service_id:o.service_id,service_name:s.name||'',quantity:o.quantity,charge:o.charge,status:o.status,link:o.link,created_at:o.created_at,remains:rem?Number(rem):(o.status==='completed'?0:null),start_count:start?Number(start):null,refill_eligible:!!(r48Refill(s)&&['completed','partial'].includes(o.status)&&ageDays<=30),cancel_allowed:!!(s.cancel===true||s.cancel===1||s.cancel==='1')&&['pending','processing','in_progress'].includes(o.status)}});const notifs=out.filter(o=>['completed','partial','cancelled','canceled'].includes(o.status)).slice(0,10).map(o=>({at:o.created_at,msg:'Order #'+o.id+' '+o.status+(o.remains!=null?' | remains '+o.remains:'')}));const deps=await sb(cfg,'deposits?user_id=eq.'+user.id+'&select=*&order=created_at.desc&limit=50').catch(()=>[]);const ledger=[];(deps||[]).forEach(d=>ledger.push({type:'Deposit',amount:d.amount,status:d.status,at:d.created_at,ref:d.transaction_id||d.id}));out.forEach(o=>{if(o.status==='cancelled'||o.status==='canceled')ledger.push({type:'Refund',amount:o.charge,status:'credited/processing',at:o.created_at,ref:'Order #'+o.id});if(o.status==='partial')ledger.push({type:'Partial refund',amount:'remains hisab se',status:o.status,at:o.created_at,ref:'Order #'+o.id})});return r48Json({ok:true,orders:out,notifications:notifs,ledger,deposit_blocked:blocked.includes(user.id),coupon_rules:r48Parse(settings.coupon_rules,{}),large_deposit_threshold:r48Num(settings.large_deposit_threshold,5000)})}
if(path==='/rules-action'){const orders=await sb(cfg,'orders?id=eq.'+Number(body.order_id)+'&user_id=eq.'+user.id+'&select=*').catch(()=>[]);const o=orders&&orders[0];if(!o)return r48Json({ok:false,error:'order not found'},404);const svcs=await sb(cfg,'services?id=eq.'+o.service_id+'&select=*').catch(()=>[]);const s=svcs&&svcs[0];if(!s)return r48Json({ok:false,error:'service not found'},404);if(body.action==='refill'){if(!r48Refill(s)||!['completed','partial'].includes(o.status))return r48Json({ok:false,error:'refill not eligible for this order'},400);const key='refill_requests_api_key_data';const log=r48Parse(settings[key],{});if(log[o.id]&&Date.now()-log[o.id]<864e5)return r48Json({ok:false,error:'ek refill request pehle se active hai'},409);log[o.id]=Date.now();await saveSetting(cfg,{},key,JSON.stringify(log))}if(body.action==='cancel'&&!(s.cancel===true||s.cancel===1||s.cancel==='1'))return r48Json({ok:false,error:'provider is service par cancel allow nahi karta'},400);const prov=await resolveProvider(cfg,{},s.provider);if(!prov||!o.provider_order_id)return r48Json({ok:false,error:'provider order available nahi'},400);try{const res=await providerCall(cfg,{action:body.action,order:o.provider_order_id},prov);return r48Json({ok:!(res&&res.error),provider_response:res})}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},502)}}
if(path==='/admin-rules'){if(!(await r48IsAdmin(cfg,user)))return r48Json({ok:false,error:'admin only'},403);if(req.method==='POST'){const allowed=['large_deposit_threshold','provider_low_balance_threshold','whatsapp_number','whatsapp_api_url','whatsapp_api_key','routing_enabled','routing_preference','margin_floor_pct','coupon_rules','deposit_blocked_users_api_key_data'];for(const k of allowed){if(body[k]!=null&&body[k]!=='')await saveSetting(cfg,{},k,typeof body[k]==='string'?body[k]:JSON.stringify(body[k]))}return r48Json({ok:true,saved:true})}return r48Json({ok:true,settings:{large_deposit_threshold:settings.large_deposit_threshold||5000,provider_low_balance_threshold:settings.provider_low_balance_threshold||50,whatsapp_number:settings.whatsapp_number||'',whatsapp_api_url:settings.whatsapp_api_url||'',whatsapp_api_key_set:!!settings.whatsapp_api_key,routing_enabled:settings.routing_enabled!==false&&settings.routing_enabled!=='0',routing_preference:settings.routing_preference||'quality',margin_floor_pct:settings.margin_floor_pct||5,coupon_rules:r48Parse(settings.coupon_rules,{})},routing_log:r48Parse(settings.routing_log_api_key_data,[]).slice(0,30),admin_alerts:r48Parse(settings.admin_alerts_api_key_data,[]).slice(0,30),daily_report:r48Parse(settings.daily_report_api_key_data,null)})}
return r48Json({ok:false,error:'unknown rules route'},404)}
async function r48Cron(cfg){if(globalThis.__r48Last&&Date.now()-globalThis.__r48Last<3600e3)return{ok:true,skipped:true};globalThis.__r48Last=Date.now();const settings=await loadSettingsMap(cfg,{}).catch(()=>({}));const now=Date.now();const orders=await sb(cfg,'orders?select=*&order=created_at.desc&limit=500').catch(()=>[]);const services=await sb(cfg,'services?select=*').catch(()=>[]);const sm={};(services||[]).forEach(s=>sm[s.id]=s);
// service quality: repeated cancel/partial or high drop -> deactivate (rules 18-20)
const stats={};(orders||[]).forEach(o=>{const st=stats[o.service_id]=stats[o.service_id]||{total:0,bad:0,drop:0};st.total++;if(['cancelled','canceled','partial'].includes(o.status))st.bad++;const rem=(String(o.provider_error||'').match(/remains[:= ]+([0-9]+)/i)||[])[1];if(o.status==='completed'&&rem&&Number(rem)>0)st.drop++});for(const id in stats){const st=stats[id];st.badRate=st.total?st.bad/st.total:0;st.dropRate=st.total?st.drop/st.total:0;const s=sm[id];if(s&&s.is_active!==false&&st.total>=8&&(st.badRate>=0.5||st.dropRate>=0.4)){await sb(cfg,'services?id=eq.'+id,{method:'PATCH',body:JSON.stringify({is_active:false})}).catch(()=>{});await r48Alert(cfg,settings,'Service ID '+id+' auto-band: cancel/partial/drop rate zyada ('+Math.round(st.badRate*100)+'%). Purane orders refill check queue mein hain.')}if(s&&r48AvgMin(s)>2880&&s.sort_order!=null){await sb(cfg,'services?id=eq.'+id,{method:'PATCH',body:JSON.stringify({sort_order:r48Num(s.sort_order,0)+100})}).catch(()=>{})}}
// deposit guards: pending reminder, large approval flag, repeat duplicate block (32,34,39,40)
const deps=await sb(cfg,'deposits?select=*&order=created_at.desc&limit=300').catch(()=>[]);const large=r48Num(settings.large_deposit_threshold,5000);const dupCount={};(deps||[]).forEach(d=>{if(d.status==='pending'&&now-new Date(d.created_at).getTime()>6*3600e3)r48Alert(cfg,settings,'Deposit pending reminder: ID '+d.id+' Rs.'+d.amount+' 6 ghante se pending hai.');if(r48Num(d.amount,0)>=large&&d.status==='pending')r48Alert(cfg,settings,'Bara deposit admin approval chahiye: ID '+d.id+' Rs.'+d.amount);if(['rejected','duplicate','fake'].includes(String(d.status).toLowerCase()))dupCount[d.user_id]=(dupCount[d.user_id]||0)+1});const blocked=r48Parse(settings.deposit_blocked_users_api_key_data,[]);let changed=false;for(const uid in dupCount){if(dupCount[uid]>=3&&!blocked.includes(uid)){blocked.push(uid);changed=true;await r48Alert(cfg,settings,'Account flag + deposit block (repeat fake/duplicate): user '+uid+'. Balance zabt nahi kiya gaya.')}}if(changed)await saveSetting(cfg,{},'deposit_blocked_users_api_key_data',JSON.stringify(blocked));
// provider low balance alert with exact amount (41) - saved message; WhatsApp sent only if API URL+key configured
const bals=r48Parse(settings.provider_balances_api_key_data,{});const lowT=r48Num(settings.provider_low_balance_threshold,50);for(const p in bals){if(r48Num(bals[p],999)<lowT)await r48Alert(cfg,settings,'Provider balance kam hai: '+p+' sirf Rs.'+bals[p]+' baqi hai (threshold Rs.'+lowT+').')}
// auto-routing pending orders (44): only clear reject/down/insufficient, never accepted/unknown
const routingLog=r48Parse(settings.routing_log_api_key_data,[]);let logChanged=false;for(const o of (orders||[]).filter(x=>x.status==='pending'&&!x.provider_order_id).slice(0,20)){const orig=sm[o.service_id];if(!orig)continue;const note=String(o.provider_error||'');if(!/(insufficient|not enough|balance|reject|invalid service|down|unavailable|api error)/i.test(note))continue;const decision=r48RouteDecision({order:o,original:orig,candidates:services,stats,settings:{routing_enabled:settings.routing_enabled,routing_preference:settings.routing_preference||'quality',margin_floor_pct:settings.margin_floor_pct},providerBalances:bals,primaryError:note});if(decision.action!=='route'){routingLog.unshift({at:new Date().toISOString(),order:o.id,primary:orig.provider,decision:decision.action,reason:decision.reason});logChanged=true;await r48Alert(cfg,settings,'Order #'+o.id+' pending: '+decision.reason);continue}const cand=decision.choice.service;const claim=await sb(cfg,'orders?id=eq.'+o.id+'&status=eq.pending&provider_order_id=is.null',{method:'PATCH',body:JSON.stringify({provider_error:'routing-claim '+new Date().toISOString()})}).catch(()=>null);if(!claim)continue;const prov=await resolveProvider(cfg,{},cand.provider);if(!prov)continue;let res=null,resErr='';try{res=await providerCall(cfg,{action:'add',service:cand.provider_service_id||cand.id,link:o.link,quantity:o.quantity},prov)}catch(e){resErr=String(e&&e.message||e)}if(res&&(res.order||res.id)){await sb(cfg,'orders?id=eq.'+o.id,{method:'PATCH',body:JSON.stringify({provider_order_id:String(res.order||res.id),status:'processing',provider_error:'routed-backup service '+cand.id})}).catch(()=>{});routingLog.unshift({at:new Date().toISOString(),order:o.id,primary:orig.provider,routed_to:cand.provider,service_id:cand.id,reason:decision.reason,primary_error:note,cost:decision.choice.cost,margin:decision.choice.margin,score:decision.choice.score});logChanged=true}else{const unknown=/(timeout|unknown|network|fetch)/i.test(String(resErr||(res&&res.error)||''));await sb(cfg,'orders?id=eq.'+o.id,{method:'PATCH',body:JSON.stringify({provider_error:unknown?'backup unknown response - duplicate se bachne ke liye dobara order nahi bheja, admin check kare':'backup reject: '+String(resErr||(res&&res.error)||'error')})}).catch(()=>{});routingLog.unshift({at:new Date().toISOString(),order:o.id,primary:orig.provider,attempted:cand.provider,decision:unknown?'unknown-no-retry':'backup-rejected',reason:decision.reason,cost:decision.choice.cost,margin:decision.choice.margin});logChanged=true;await r48Alert(cfg,settings,'Order #'+o.id+' backup routing '+(unknown?'unknown response, dobara order nahi bheja':'reject')+'; admin check kare.')}}
if(logChanged)await saveSetting(cfg,{},'routing_log_api_key_data',JSON.stringify(routingLog.slice(0,100)));
// daily admin report snapshot (49)
const today=new Date().toISOString().slice(0,10);const todays=(orders||[]).filter(o=>String(o.created_at||'').startsWith(today));const sales=todays.reduce((a,o)=>a+r48Num(o.charge,0),0);const refunds=todays.filter(o=>['cancelled','canceled','partial'].includes(o.status)).reduce((a,o)=>a+r48Num(o.charge,0),0);const stuck=(orders||[]).filter(o=>['pending','processing','in_progress'].includes(o.status)&&now-new Date(o.created_at).getTime()>12*3600e3).map(o=>o.id);const badServices=Object.keys(stats).filter(id=>stats[id].total>=8&&stats[id].badRate>=0.5);await saveSetting(cfg,{},'daily_report_api_key_data',JSON.stringify({date:today,sales:Math.round(sales*100)/100,estimated_profit:Math.round((sales*0.3)*100)/100,refunds:Math.round(refunds*100)/100,orders:today.length?todays.length:0,stuck_orders:stuck.slice(0,50),low_provider_balances:Object.keys(bals).filter(p=>r48Num(bals[p],999)<lowT).map(p=>({provider:p,balance:bals[p]})),bad_services:badServices,generated_at:new Date().toISOString()}));return{ok:true,rules48:true}}
if(typeof globalThis!=='undefined')globalThis.__r48={r48RouteDecision,r48Kind,r48Refill};
// RULES48_END

async function r48Catalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=txt(s);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['Instagram',/instagram|\big\b/],['TikTok',/tiktok|tik tok/],['YouTube',/youtube|\byt\b/],['Telegram',/telegram/],['WhatsApp',/whatsapp/],['Twitter/X',/twitter/],['Snapchat',/snapchat/],['LinkedIn',/linkedin/],['Spotify',/spotify/],['Discord',/discord/],['Twitch',/twitch/],['Threads',/threads/],['Google',/google|gmail/],['Website',/website|traffic/]])if(r.test(t))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,noRefillActive:a.filter(s=>refill(s)==='no').length,refillActive:a.filter(s=>refill(s)==='yes').length,broken:S.filter(broken).length,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0;const patch=async(s,b)=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'PATCH',headers:H,body:JSON.stringify(b)});return r.ok};const del=async s=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=eq.'+encodeURIComponent(s.id),{method:'DELETE',headers:H});return r.ok};const seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||!['Facebook','TikTok','Instagram'].includes(plat(s))){if(S.indexOf(s)%40!==globalThis.__chunk){}else if(hasHist(s)){if(act(s))await patch(s,{active:false})?newlyHidden++:failed++}else await del(s)?deleted++:failed++}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const[g,list]of Object.entries(groups)){if(Object.keys(groups).indexOf(g)%40!==globalThis.__chunk)continue;const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');if(!await patch(s,{active:true,category:cat}))failed++}else if(act(s)){await patch(s,{active:false})?newlyHidden++:failed++}}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,fields:Object.keys(p),services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const margin=+(sm.margin_percent??sm.profit_margin??sm.margin??50);const actS=S.filter(s=>act(s)&&['Facebook','TikTok','Instagram'].includes(plat(s)));const ratios=[];const items=actS.map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];if(pr>0&&+s.rate>0)ratios.push((+s.rate)/pr);return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null}});ratios.sort((a,b)=>a-b);const med=ratios.length?ratios[Math.floor(ratios.length/2)]:0;const fx=+(sm.usd_rate||0)||(med?med/(1+margin/100):280);items.forEach(x=>x.costPKR=x.costUSD==null?null:x.costUSD*fx);const sum=f=>items.filter(f).reduce((a,x)=>a+(x.costUSD||0),0);const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,providerInfo:provInfo,marginPercentAssumedFromSettings:margin,medianSellToProviderRatio:med,fxPKRperUSD:fx,missingRates:items.filter(x=>x.costUSD==null).length,premiumUSD:sum(x=>/premium/i.test(x.category)),cheapestUSD:sum(x=>/cheapest/i.test(x.category)),totalUSD:sum(()=>true),premiumPKR:sum(x=>/premium/i.test(x.category))*fx,cheapestPKR:sum(x=>/cheapest/i.test(x.category))*fx,totalPKR:sum(()=>true)*fx,top10:items.filter(x=>/cheapest/i.test(x.category)&&x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48OrigHandle=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48OrigHandle(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{globalThis.__chunk=+(body.chunk||0);return r48Json(await r48Catalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};

async function r48BulkCatalogue(cfg){const H={apikey:cfg.SUPABASE_SERVICE_KEY,Authorization:'Bearer '+cfg.SUPABASE_SERVICE_KEY,'Content-Type':'application/json',Prefer:'return=minimal'};const get=async p=>{const r=await fetch(cfg.SUPABASE_URL+'/rest/v1/'+p,{headers:H});return r.ok?await r.json():[]};let S=await get('services?select=*&limit=1000');const O=await get('orders?select=service_id,status&limit=2000');const norm=x=>String(x||'').normalize('NFKD').toLowerCase();const txt=s=>norm(s.name)+' '+norm(s.category);const plat=s=>{const t=norm(s.name);for(const[p,r]of[['Facebook',/facebook|\bfb\b/],['TikTok',/tiktok|tik tok/],['Instagram',/instagram/]])if(r.test(t))return p;const c=norm(s.category);for(const[p,r]of[['Facebook',/facebook/],['TikTok',/tiktok/],['Instagram',/instagram/]])if(r.test(c))return p;return'Other'};const typ=s=>{const t=txt(s);for(const[p,r]of[['Live Likes',/live.*like|like.*live/],['Live Views',/live.*(view|viewer|watch)|viewer/],['Watch Time',/watch ?time|watch hours/],['Comment Likes',/comment.*like/],['Subscribers',/subscriber/],['Followers',/follower/],['Members',/member/],['Comments',/comment/],['Reactions',/reaction/],['Likes',/like/],['Views',/view|play/],['Shares',/share|repost|retweet/],['Saves',/save/],['Story',/story|stories/],['Votes',/vote|poll/],['Premium',/premium|subscription|canva/],['Reviews',/review|rating/],['Traffic',/traffic|visit/]])if(r.test(t))return p;return'Other'};const mod=s=>{const t=txt(s),m=[];if(/\bads\b|advertis/.test(t))m.push('Ads');if(/monetiz/.test(t))m.push('Monetizable');if(/bangladesh/.test(t))m.push('Bangladesh');if(/pakistan/.test(t))m.push('Pakistan');if(/egypt/.test(t))m.push('Egypt');if(/arab/.test(t))m.push('Arab');if(/india|indian/.test(t))m.push('India');if(/\bbot/.test(t))m.push('Bot');return m.join(' ')};const life=s=>/life\s*time\s*(refill|guarantee)/.test(txt(s));const refill=s=>/no ?refill|non ?refill|without refill|no guarantee/.test(txt(s))?'no':/refill|guarantee|non.?drop|no drop|lifetime/.test(txt(s))?'yes':'unknown';const act=s=>!!s.active;const broken=s=>!(+s.rate>0)||!(+s.max>0)||(+s.min>0&&+s.min>+s.max);const grp=s=>plat(s)+' | '+typ(s)+(mod(s)?' | '+mod(s):'');const audit=()=>{const a=S.filter(act);const by={};a.forEach(s=>by[grp(s)]=(by[grp(s)]||0)+1);const pp={};for(const pl of['Facebook','TikTok','Instagram']){const x=a.filter(s=>plat(s)===pl);pp[pl]={active:x.length,premium:x.filter(s=>/premium/i.test(s.category||'')).length,cheapest:x.filter(s=>/cheapest/i.test(s.category||'')).length}}return{total:S.length,active:a.length,hidden:S.length-a.length,premiumLifetimeActive:a.filter(life).length,premiumCategoryActive:a.filter(s=>/premium/i.test(s.category||'')).length,cheapestActive:a.filter(s=>/cheapest/i.test(s.category||'')).length,premiumNonLifetime:a.filter(s=>/premium/i.test(s.category||'')&&!life(s)).length,otherPlatformActive:a.filter(s=>plat(s)==='Other').length,noRefillActive:a.filter(s=>refill(s)==='no').length,byPlatform:pp,byGroup:by}};const before=audit();const hist=new Set(O.map(o=>String(o.service_id)));const hasHist=s=>hist.has(String(s.id))||hist.has(String(s.provider_service_id));let deleted=0,newlyHidden=0,kept=0,failed=0,historyHidden=0;const upd=[],delIds=[],seen=new Set(),cand=[];for(const s of S){const dk=(s.provider||'')+'|'+(s.provider_service_id||'');const dup=dk.length>2&&seen.has(dk);seen.add(dk);if(broken(s)||dup||plat(s)==='Other'){if(hasHist(s)){historyHidden++;if(act(s)){upd.push({...s,active:false});newlyHidden++}}else{delIds.push(s.id);deleted++}}else cand.push(s)}const groups={};cand.forEach(s=>{(groups[grp(s)]=groups[grp(s)]||[]).push(s)});const score=s=>(refill(s)==='yes'?100:refill(s)==='unknown'?20:-50)+(/non.?drop|no drop/.test(txt(s))?30:0)+(/guarantee|lifetime/.test(txt(s))?20:0)+(/instant|fast/.test(txt(s))?15:0)-Math.min(40,(+s.rate||0)/50);for(const entry of Object.entries(groups)){const g=entry[0],list=entry[1];const sorted=[...list].sort((a,b)=>score(b)-score(a)||(+a.rate)-(+b.rate));let keep=sorted.filter(life);const cheap=sorted.filter(s=>!life(s)),picked=[];for(const s of cheap){if(picked.length>=3)break;if(refill(s)==='no'&&picked.some(x=>refill(x)==='no')&&cheap.some(x=>refill(x)!=='no'&&!picked.includes(x)))continue;picked.push(s)}keep=keep.concat(picked);for(const s of list){if(keep.includes(s)){kept++;const cat=g.replace(/ \| /g,' » ')+(life(s)?' [Premium - Lifetime Refill]':' [Cheapest] - No Support');upd.push({...s,active:true,category:cat})}else if(act(s)){upd.push({...s,active:false});newlyHidden++}}}if(upd.length){const ur=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(upd)});if(!ur.ok){failed+=upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(delIds.length){const dr=await fetch(cfg.SUPABASE_URL+'/rest/v1/services?id=in.('+delIds.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok){failed+=delIds.length;console.log('bulk delete failed',dr.status,await dr.text())}}if(_upd.length){const ur=await fetch(cfg.url+'/rest/v1/services?on_conflict=id',{method:'POST',headers:{...H,Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(_upd)});if(!ur.ok){failed+=_upd.length;console.log('bulk update failed',ur.status,await ur.text())}}if(_del.length){const dr=await fetch(cfg.url+'/rest/v1/services?id=in.('+_del.map(x=>'"'+x+'"').join(',')+')',{method:'DELETE',headers:H});if(!dr.ok)failed+=_del.length}S=await get('services?select=*&limit=1000');if(globalThis.__chunk<39)return{ok:true,before,deleted,newlyHidden,keptActive:kept,failed,after:audit()};const provs=await get('providers?select=*');const rates={},provInfo=[];for(const p of provs){const url=p.api_url||p.url||p.endpoint,key=p.api_key||p.key||p.token,name=p.name||p.id;let n=0;if(url&&key){try{const rr=await fetch(url,{method:'POST',body:new URLSearchParams({key,action:'services'})});const jj=await rr.json();if(Array.isArray(jj)){n=jj.length;jj.forEach(it=>rates[name+'|'+it.service]=+it.rate)}}catch(e){}}provInfo.push({name,services:n})}const setRows=await get('settings?select=key,value');const sm={};setRows.forEach(x=>sm[x.key]=x.value);const fx=+(sm.usd_rate||276.43);const items=S.filter(s=>act(s)&&plat(s)!=='Other'&&/cheapest/i.test(s.category||'')).map(s=>{const pr=rates[s.provider+'|'+s.provider_service_id];return{platform:plat(s),id:s.provider_service_id,name:s.name,category:s.category,min:+s.min,providerRateUSD:pr||null,costUSD:pr?pr*(+s.min)/1000:null,costPKR:pr?pr*(+s.min)/1000*fx:null}});const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={cheapestServices:pi.length,missingRates:pi.filter(x=>x.costUSD==null).length,totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const byPlatform={};for(const pl of['Facebook','TikTok','Instagram']){const pi=items.filter(x=>x.platform===pl);byPlatform[pl]={services:pi.length,premiumUSD:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),cheapestUSD:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costUSD||0),0),totalUSD:pi.reduce((a,x)=>a+(x.costUSD||0),0),premiumPKR:pi.filter(x=>/premium/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),cheapestPKR:pi.filter(x=>/cheapest/i.test(x.category)).reduce((a,x)=>a+(x.costPKR||0),0),totalPKR:pi.reduce((a,x)=>a+(x.costPKR||0),0)}}const testCost={byPlatform,scope:'Cheapest only, Facebook/TikTok/Instagram only',fxPKRperUSD:fx,providerInfo:provInfo,missingRates:items.filter(x=>x.costUSD==null).length,byPlatform,totalUSD:items.reduce((a,x)=>a+(x.costUSD||0),0),totalPKR:items.reduce((a,x)=>a+(x.costPKR||0),0),top10:items.filter(x=>x.costUSD!=null).sort((a,b)=>b.costUSD-a.costUSD).slice(0,10)};return{ok:true,before,deleted,newlyHidden,historyHidden,keptActive:kept,failed,after:audit(),testCost}}
const _r48BulkOrig=r48Handle;r48Handle=async function(req,env,path){if(path!=='/catalogue-cleanup')return _r48BulkOrig(req,env,path);const cfg=getConfig(env);let body={};try{body=await req.clone().json()}catch(e){}const user=await r48Auth(cfg,req,body);if(!user)return r48Json({ok:false,error:'login required'},401);if(!await r48IsAdmin(cfg,user))return r48Json({ok:false,error:'admin only'},403);try{return r48Json(await r48BulkCatalogue(cfg))}catch(e){return r48Json({ok:false,error:String(e&&e.message||e)},500)}};
