// Serves the static site as-is, plus two small API routes: the contact
// form, and a cached read of the featured-products feed. Everything else
// falls straight through to the static assets — see wrangler.jsonc's
// "assets" binding. "run_worker_first" there makes every request (static
// files included) pass through fetch() below, so the HTTPS redirect and the
// security headers apply to the whole site, not just the API routes.
import { EmailMessage } from 'cloudflare:email';
import { getSettings, injectSettings } from './settings.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Plain http:// used to serve the page unencrypted. Send it to https://
    // (308 keeps the method, so a POST stays a POST). Local `wrangler dev`
    // runs on http://localhost, so leave that alone.
    if (url.protocol === 'http:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 308);
    }

    return withSecurityHeaders(await route(request, env, ctx, url));
  }
};

async function route(request, env, ctx, url) {
  if (url.pathname === '/api/contact' && request.method === 'POST') {
    return handleContact(request, env);
  }

  if (url.pathname === '/api/featured' && request.method === 'GET') {
    return handleFeatured(ctx);
  }

  if (url.pathname.startsWith('/img/') && request.method === 'GET') {
    return handleImage(url, ctx);
  }

  if ((url.pathname === '/' || url.pathname === '/index.html') && request.method === 'GET') {
    return handlePage(request, env, ctx);
  }

  return env.ASSETS.fetch(request);
}

// The page with the owner's current hours, phones and notice written into it
// (see settings.js). Any failure here must still give the visitor the page.
async function handlePage(request, env, ctx) {
  // No conditional headers: a 304 would leave old hours in the visitor's browser.
  const headers = new Headers(request.headers);
  headers.delete('If-None-Match');
  headers.delete('If-Modified-Since');
  const [page, settings] = await Promise.all([
    env.ASSETS.fetch(new Request(request, { headers })),
    getSettings(env, ctx, SUPABASE_URL, SUPABASE_ANON_KEY).catch(function (e) {
      console.error('Site settings failed:', e);
      return null;
    })
  ]);
  return page.status === 200 ? injectSettings(page, settings) : page;
}

// Browser-side protections sent with every response.
// - HSTS: once a visitor has been here over https, their browser refuses
//   plain http for a year. No includeSubDomains/preload — opt in later on
//   purpose, since those are hard to undo.
// - CSP: only this site, Google Fonts and the Google Maps embeds may load.
//   'unsafe-inline' stays for scripts and styles because index.html keeps its
//   script and styles inline (and Cloudflare injects a small inline script);
//   the rest still blocks plugins, foreign <base>/<form> targets, foreign
//   scripts and being framed by another site.
// If the page later loads something from a new domain (analytics, a widget,
// photos from elsewhere), add that domain here or the browser will block it.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src https://www.google.com https://maps.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  'upgrade-insecure-requests'
].join('; ');

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'Content-Security-Policy': CSP,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin'
};

function withSecurityHeaders(response) {
  // Responses from fetch()/cache/ASSETS have read-only headers — copy first.
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    out.headers.set(name, value);
  }
  return out;
}

// Same anon key already embedded in index.html's page source (and in both
// POS apps) — safe to hold here too, RLS on the underlying tables is the
// real boundary, not key secrecy.
const SUPABASE_URL = 'https://bpxakmnifkrsbjhiytqf.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJweGFrbW5pZmtyc2JqaGl5dHFmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjQ2MTMzNDgsImV4cCI6MjA4MDE4OTM0OH0.kgfljhRJeLtBIy7U8QU7DEGgRdBwcquH9QVLuhalMEY';

// Which 12 products are eligible already rotates once per calendar day
// server-side (rpc_get_featured_products picks a date-seeded 12 of
// whatever's checked "Feature on website" in Manage Catalogue), so a short
// edge cache here doesn't change what a visitor sees within a given day —
// it only bounds how many times that query actually reaches Postgres.
// Every page load was hitting the production POS database directly,
// uncached; this puts Cloudflare's own cache (already in the request path,
// previously unused) in front of it instead.
const FEATURED_CACHE_SECONDS = 60;

async function handleFeatured(ctx) {
  const cache = caches.default;
  // A fixed, query-string-free cache key — the feed takes no per-visitor
  // input, so every visitor shares one cache entry.
  const cacheKey = new Request('https://slebute.lt/api/featured');

  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const upstream = await fetch(SUPABASE_URL + '/rest/v1/rpc/rpc_get_featured_products', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: 'Bearer ' + SUPABASE_ANON_KEY
    },
    body: '{}'
  });

  let bodyText = await upstream.text();

  if (!upstream.ok) {
    // Don't cache a failure — the next request should retry against
    // Supabase rather than being stuck serving an error for 60s.
    return new Response(bodyText, {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  bodyText = routePhotosThroughEdge(bodyText);

  const response = new Response(bodyText, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=' + FEATURED_CACHE_SECONDS
    }
  });

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// Product photos live in Supabase's public "pos-images" bucket, which serves
// them `Cache-Control: private, no-cache` — every page view was a fresh
// download from Supabase (the egress we pay for). The feed below rewrites
// those URLs to this Worker's own /img/<file> route, which downloads each
// photo from Supabase once and then serves it from Cloudflare's cache (and the
// visitor's browser) for a year. Safe because the app names every upload
// uniquely (timestamp + random), so a replaced photo is always a new URL.
const PHOTO_PREFIX = SUPABASE_URL + '/storage/v1/object/public/pos-images/';
const PHOTO_NAME = /^[A-Za-z0-9._-]{1,128}\.(jpe?g|png|webp|gif|avif)$/i;
const PHOTO_CACHE_SECONDS = 31536000;

// Rewrites the Supabase photo URLs in the featured feed to /img/<file>. Any
// other URL, or a feed that isn't the expected JSON, passes through untouched.
function routePhotosThroughEdge(bodyText) {
  try {
    const items = JSON.parse(bodyText);
    if (!Array.isArray(items)) return bodyText;
    items.forEach(function (item) {
      if (!item || !Array.isArray(item.images)) return;
      item.images = item.images.map(function (src) {
        if (typeof src !== 'string' || !src.startsWith(PHOTO_PREFIX)) return src;
        const name = src.slice(PHOTO_PREFIX.length);
        return PHOTO_NAME.test(name) ? '/img/' + name : src;
      });
    });
    return JSON.stringify(items);
  } catch (e) {
    return bodyText;
  }
}

async function handleImage(url, ctx) {
  const name = url.pathname.slice('/img/'.length);
  // Only plain file names from the one bucket — never a path, so this can't be
  // used to read anything else from Supabase or to proxy arbitrary URLs.
  if (!PHOTO_NAME.test(name)) {
    return new Response('Not found', { status: 404 });
  }

  const cache = caches.default;
  const cacheKey = new Request(url.origin + '/img/' + name);

  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const upstream = await fetch(PHOTO_PREFIX + name);
  const type = upstream.headers.get('Content-Type') || '';
  if (!upstream.ok || !type.startsWith('image/')) {
    // Missing or odd — don't cache, so a photo uploaded a moment later works.
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } });
  }

  const response = new Response(await upstream.arrayBuffer(), {
    status: 200,
    headers: {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=' + PHOTO_CACHE_SECONDS + ', immutable'
    }
  });

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

const CONTACT_HOURLY_CAP = 20;

async function handleContact(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: 'Neteisingi duomenys.' }, 400);
  }

  const name = String(body.name || '').trim();
  const contact = String(body.contact || '').trim();
  const message = String(body.message || '').trim();
  const honeypot = String(body.website || '').trim();

  // A hidden field real visitors never see or fill — a non-empty value
  // means a bot filled every field on the page. Pretend success so the
  // bot doesn't learn to try again with the field left blank.
  if (honeypot) {
    return jsonResponse({ ok: true });
  }

  if (!name || !contact || !message) {
    return jsonResponse({ ok: false, error: 'Užpildykite visus laukus.' }, 400);
  }
  if (name.length > 200 || contact.length > 200 || message.length > 4000) {
    return jsonResponse({ ok: false, error: 'Tekstas per ilgas.' }, 400);
  }

  // Flood protection, two layers. A script that skips the honeypot could
  // otherwise fill the D1 table and the owner's inbox.
  //  1. Per visitor: CONTACT_LIMITER (wrangler.jsonc) allows 3 a minute per IP.
  //  2. Whole site: at most CONTACT_HOURLY_CAP stored messages per hour, which
  //     also covers a flood spread over many IPs. Real traffic is a few a day.
  const tooMany = { ok: false, error: 'Per daug užklausų. Pabandykite po kelių minučių arba paskambinkite.' };
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.CONTACT_LIMITER) {
    const { success } = await env.CONTACT_LIMITER.limit({ key: 'contact:' + ip });
    if (!success) return jsonResponse(tooMany, 429);
  }
  try {
    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const row = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM contact_submissions WHERE created_at > ?'
    ).bind(since).first();
    if (row && row.n >= CONTACT_HOURLY_CAP) return jsonResponse(tooMany, 429);
  } catch (e) {
    // A failed count must not block a real customer — the insert below
    // reports its own errors.
    console.error('Contact hourly cap check failed:', e);
  }

  try {
    await env.DB.prepare(
      'INSERT INTO contact_submissions (name, contact, message, created_at) VALUES (?, ?, ?, ?)'
    ).bind(name, contact, message, new Date().toISOString()).run();
  } catch (e) {
    return jsonResponse({ ok: false, error: 'Nepavyko išsaugoti. Bandykite vėliau.' }, 500);
  }

  // The D1 row above is the durable record of this submission — a failed
  // notification email must never fail the customer's submission, so this
  // is best-effort and swallows its own errors.
  var notified = 'failed';
  try {
    notified = await notifyNewContact(env, name, contact, message);
  } catch (e) {
    console.error('Contact notification email failed:', e);
  }

  // X-Notify tells whoever tests the form (curl / devtools) whether the email went out; the customer-facing body is unchanged.
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'X-Notify': notified }
  });
}

// Owner notification for every contact-form submission (reservations included).
// Two sending styles, tried in order; the first that works wins and its name is returned:
//  1. 'routing' - Cloudflare Email Routing send_email binding: a raw MIME message to the
//     verified destination address in wrangler.jsonc. Works while Email Routing is on for
//     slebute.lt and uzdanavicius@gmail.com is a verified destination.
//  2. 'service' - Cloudflare Email Service object form; needs slebute.lt onboarded for
//     Email Sending (adds cf-bounce SPF/DKIM records).
// If both reject, the error is thrown to handleContact, which logs it and sets X-Notify: failed.
const NOTIFY_FROM = 'kontaktai@slebute.lt';
const NOTIFY_TO = 'uzdanavicius@gmail.com';

function utf8Base64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  return b64.replace(/(.{76})/g, '$1\r\n');
}

function buildMime(subject, text) {
  return [
    'From: =?UTF-8?B?' + utf8Base64('Šlebutė svetainė').replace(/\r\n/g, '') + '?= <' + NOTIFY_FROM + '>',
    'To: ' + NOTIFY_TO,
    'Subject: =?UTF-8?B?' + utf8Base64(subject).replace(/\r\n/g, '') + '?=',
    'Date: ' + new Date().toUTCString().replace('GMT', '+0000'),
    'Message-ID: <' + crypto.randomUUID() + '@slebute.lt>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    utf8Base64(text)
  ].join('\r\n');
}

async function notifyNewContact(env, name, contact, message) {
  const isReservation = /pasimatuoti/i.test(message);
  const subject = (isReservation ? 'Rezervacija pasimatuoti' : 'Nauja užklausa') + ' iš slebute.lt — ' + name.slice(0, 40);
  const text = 'Vardas: ' + name + '\nKontaktas: ' + contact + '\n\nŽinutė:\n' + message;

  let routingError = '';
  try {
    await env.EMAIL.send(new EmailMessage(NOTIFY_FROM, NOTIFY_TO, buildMime(subject, text)));
    return 'routing';
  } catch (e) {
    routingError = String((e && e.message) || e);
    console.error('Email Routing style send failed, trying Email Service style:', e);
  }
  try {
    await env.EMAIL.send({ from: NOTIFY_FROM, to: NOTIFY_TO, subject: subject, text: text });
  } catch (e2) {
    throw new Error('routing: ' + routingError + ' | service: ' + String((e2 && e2.message) || e2));
  }
  return 'service';
}

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' }
  });
}
