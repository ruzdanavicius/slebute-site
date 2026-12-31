// Website settings the owner edits in SlebuteApp (Svetainė): opening hours,
// special days, closures, shop phones and one notice line. The Worker writes
// them into index.html before it is sent, so visitors never see old hours flash.
//
// Where they come from, in order:
//  1. Cloudflare's cache (60 s)
//  2. Supabase, rpc_get_site_settings (1.5 s limit)
//  3. the last good copy, kept in D1 (table site_settings_copy)
//  4. nothing: index.html then uses its own built-in hours

const CACHE_SECONDS = 60;
const TIMEOUT_MS = 1500;
const CACHE_KEY = 'https://slebute.lt/__site-settings';
export const STORE_KEYS = { SESK: 'seskine', PASIL: 'pasilaiciai' };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isHours(h) {
  return h === null || (Array.isArray(h) && h.length === 2 && h.every(Number.isInteger) && h[0] >= 0 && h[0] < h[1] && h[1] <= 1440);
}

// Returns only the fields we know, or null when anything about the hours looks wrong.
export function cleanSettings(raw) {
  if (!raw || raw.v !== 1 || !raw.stores) return null;
  const stores = {};
  for (const [code, key] of Object.entries(STORE_KEYS)) {
    const s = raw.stores[code];
    if (!s || !Array.isArray(s.week) || s.week.length !== 3 || !s.week.every(isHours)) return null;
    const days = {};
    for (const [day, hours] of Object.entries(s.days || {})) {
      if (!DAY.test(day) || !isHours(hours)) return null;
      days[day] = hours;
    }
    const closures = (s.closures || []).map((c) => ({ from: c.from, reopen: c.reopen }));
    if (!closures.every((c) => DAY.test(c.from) && DAY.test(c.reopen) && c.from < c.reopen)) return null;
    const phone = typeof s.phone === 'string' && /^\+?[0-9 ()-]{5,20}$/.test(s.phone) ? s.phone : null;
    stores[key] = { week: s.week, days, closures, phone };
  }
  const n = raw.notice;
  const notice = n && typeof n.text === 'string' && n.text && DAY.test(n.until) ? { text: n.text.slice(0, 120), until: n.until } : null;
  return { v: 1, stores, notice };
}

async function fromSupabase(supabaseUrl, anonKey) {
  const res = await fetch(supabaseUrl + '/rest/v1/rpc/rpc_get_site_settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: 'Bearer ' + anonKey },
    body: '{}',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok) throw new Error('rpc_get_site_settings: HTTP ' + res.status);
  const clean = cleanSettings(await res.json());
  if (!clean) throw new Error('rpc_get_site_settings: unexpected shape');
  return clean;
}

async function readCopy(db) {
  try {
    const row = await db.prepare('SELECT body FROM site_settings_copy WHERE id = 1').first();
    return row ? JSON.parse(row.body) : null;
  } catch (e) {
    return null; // the table does not exist until the first successful read
  }
}

async function saveCopy(db, body) {
  try {
    const old = await readCopy(db);
    if (old && JSON.stringify(old) === body) return;
    await db.prepare('CREATE TABLE IF NOT EXISTS site_settings_copy (id INTEGER PRIMARY KEY, body TEXT NOT NULL, saved_at TEXT NOT NULL)').run();
    await db.prepare('INSERT INTO site_settings_copy (id, body, saved_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, saved_at = excluded.saved_at')
      .bind(body, new Date().toISOString()).run();
  } catch (e) {
    console.error('Saving the settings copy failed:', e);
  }
}

export async function getSettings(env, ctx, supabaseUrl, anonKey) {
  const cache = caches.default;
  const key = new Request(CACHE_KEY);
  try {
    const hit = await cache.match(key);
    if (hit) return await hit.json();
  } catch (e) { /* a broken cache entry must not break the page */ }

  let settings = null;
  try {
    settings = await fromSupabase(supabaseUrl, anonKey);
    ctx.waitUntil(saveCopy(env.DB, JSON.stringify(settings)));
  } catch (e) {
    console.error('Site settings: using the saved copy.', e);
    settings = await readCopy(env.DB);
  }
  // The fallback is cached too, so an outage does not slow down every visit.
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(settings), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + CACHE_SECONDS }
  })));
  return settings;
}

export function vilniusToday() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Vilnius' });
}

const clock = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
function dayBefore(iso) {
  return new Date(Date.parse(iso + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
}

// Search engines read the hours from the JSON-LD block, so it gets the same data.
export function applyToJsonLd(text, settings) {
  const data = JSON.parse(text);
  const spec = (hours, extra) => ({ '@type': 'OpeningHoursSpecification', ...extra, opens: hours ? clock(hours[0]) : '00:00', closes: hours ? clock(hours[1]) : '00:00' });
  for (const node of data['@graph']) {
    const store = settings.stores[String(node['@id'] || '').split('#')[1]];
    if (!store || node['@type'] !== 'ClothingStore') continue;
    const names = [['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], 'Saturday', 'Sunday'];
    node.openingHoursSpecification = names.map((d, i) => store.week[i] && spec(store.week[i], { dayOfWeek: d })).filter(Boolean);
    const special = Object.keys(store.days).sort().map((d) => spec(store.days[d], { validFrom: d, validThrough: d }))
      .concat(store.closures.map((c) => spec(null, { validFrom: c.from, validThrough: dayBefore(c.reopen) })));
    if (special.length) node.specialOpeningHoursSpecification = special;
    else delete node.specialOpeningHoursSpecification;
    if (store.phone) node.telephone = store.phone;
  }
  return JSON.stringify(data, null, 2);
}

// "<" is escaped so text typed by an admin can never close the script tag.
export const forScript = (json) => json.replace(/</g, '\\u003c');

export function injectSettings(response, settings) {
  if (!settings) return response;
  let ld = '';
  const rewriter = new HTMLRewriter()
    .on('script#site-settings', {
      element(el) { el.setInnerContent(forScript(JSON.stringify({ stores: settings.stores })), { html: true }); }
    })
    .on('script#site-jsonld', {
      text(chunk) {
        ld += chunk.text;
        if (!chunk.lastInTextNode) { chunk.remove(); return; }
        let out = ld;
        try { out = forScript(applyToJsonLd(ld, settings)); } catch (e) { console.error('JSON-LD left as it was:', e); }
        chunk.replace(out, { html: true });
      }
    });
  if (settings.notice && settings.notice.until >= vilniusToday()) {
    rewriter.on('#site-notice', {
      element(el) { el.removeAttribute('hidden'); el.setInnerContent(settings.notice.text); } // plain text: HTML is escaped
    });
  }
  const out = rewriter.transform(response);
  const headers = new Headers(out.headers);
  // The file's own ETag no longer describes what we send.
  headers.delete('ETag');
  headers.delete('Last-Modified');
  headers.set('Cache-Control', 'no-cache');
  return new Response(out.body, { status: out.status, headers });
}
