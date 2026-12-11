// Verrou serveur des formations payantes :
//   « L'Algérie a pensé »               → /algerie/*
//   « Le nationalisme noir américain »  → /nationalisme-noir/*
//
// Ce Worker ne s'exécute que sur ces chemins (voir run_worker_first dans
// wrangler.jsonc). Tout le reste du site est servi directement en statique.
//
// Réglages à poser dans Cloudflare (Workers → lautrerecit → Settings →
// « Runtime variables and secrets », PAS dans Builds), en type « Secret » :
//   ALGERIE_CODE      le code d'accès Algérie (ex. algerieform)
//   NATIONALISME_CODE le code d'accès nationalisme noir (ex. noirform)
//   SESSION_SECRET    une longue chaîne aléatoire qui signe les cookies.
//                     La changer déconnecte tout le monde d'un coup.
// Liaison R2 (dans wrangler.jsonc) : VIDEOS → bucket algerie-videos.
// Les vidéos du nationalisme noir y sont rangées sous « nationalisme-noir/ ».

const SESSION_DAYS = 365;

// Une entrée par formation. Chaque formation a son cookie, son code et son
// préfixe de jeton : un accès Algérie n'ouvre pas le nationalisme noir.
const FORMATIONS = [
  {
    base: '/algerie',
    cookie: 'ar_algerie',
    codeVar: 'ALGERIE_CODE',
    tokenTag: 'v1',
    videoName: /^m(0[1-9]|1[0-5])\.mp4$/,
    videoKey: (name) => name,
  },
  {
    base: '/nationalisme-noir',
    cookie: 'ar_nationalisme',
    codeVar: 'NATIONALISME_CODE',
    tokenTag: 'nn1',
    videoName: /^(intro-m[1-6]|c[1-5]-m[1-6])\.mp4$/,
    videoKey: (name) => `nationalisme-noir/${name}`,
  },
];

function formationFor(path) {
  return FORMATIONS.find((f) => path === f.base || path.startsWith(`${f.base}/`)) || null;
}
const loginPath = (f) => `${f.base}/connexion/`;
const videoPrefix = (f) => `${f.base}/video/`;

const enc = new TextEncoder();

function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

// Comparaison à temps constant (évite de deviner le code caractère par caractère).
async function sameText(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function makeToken(f, secret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const payload = `${f.tokenTag}.${exp}`;
  return `${payload}.${await hmac(secret, payload)}`;
}

async function validToken(f, token, secret) {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== f.tokenTag) return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const expected = await hmac(secret, `${parts[0]}.${parts[1]}`);
  return sameText(parts[2], expected);
}

// N'accepte qu'un retour vers une page de la formation (pas de redirection ouverte).
function safeRedirect(f, value) {
  const home = `${f.base}/`;
  if (typeof value !== 'string') return home;
  if (!value.startsWith(home) || value.startsWith('//') || value.includes('\\')) return home;
  if (value.startsWith(loginPath(f))) return home;
  return value;
}

function redirect(location, extraHeaders = {}) {
  return new Response(null, {
    status: 303,
    headers: { Location: location, 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

function sessionCookie(f, value, maxAge) {
  return `${f.cookie}=${value}; Path=${f.base}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

// Réponse privée : jamais mise en cache partagé, jamais indexée.
function privatize(response) {
  const r = new Response(response.body, response);
  r.headers.set('Cache-Control', 'private, no-store');
  r.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return r;
}

async function handleLogin(f, request, env) {
  const form = await request.formData().catch(() => null);
  const code = String(form?.get('code') ?? '').trim().toLowerCase();
  const back = safeRedirect(f, String(form?.get('redirect') ?? ''));
  const expected = String(env[f.codeVar] ?? '').trim().toLowerCase();

  if (!expected || !env.SESSION_SECRET || !code || !(await sameText(code, expected))) {
    return redirect(`${loginPath(f)}?erreur=1&redirect=${encodeURIComponent(back)}`);
  }
  const token = await makeToken(f, env.SESSION_SECRET);
  return redirect(back, { 'Set-Cookie': sessionCookie(f, token, SESSION_DAYS * 86400) });
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const suffix = Math.min(Number(m[2]), size);
    return { offset: size - suffix, length: suffix };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) return 'invalid';
  return { offset: start, length: end - start + 1 };
}

async function handleVideo(f, request, env, name) {
  if (!f.videoName.test(name)) return new Response('Introuvable', { status: 404 });
  if (!env.VIDEOS) return new Response('Vidéos non configurées', { status: 500 });

  const key = f.videoKey(name);
  const head = await env.VIDEOS.head(key);
  if (!head) return new Response('Introuvable', { status: 404 });
  const size = head.size;

  const headers = new Headers();
  headers.set('Content-Type', head.httpMetadata?.contentType || 'video/mp4');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'private, max-age=3600');
  headers.set('ETag', head.httpEtag);
  headers.set('X-Robots-Tag', 'noindex, nofollow');

  if (request.method === 'HEAD') {
    headers.set('Content-Length', String(size));
    return new Response(null, { status: 200, headers });
  }

  const range = parseRange(request.headers.get('Range'), size);
  if (range === 'invalid') {
    headers.set('Content-Range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    const obj = await env.VIDEOS.get(key, { range });
    if (!obj) return new Response('Introuvable', { status: 404 });
    headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`);
    headers.set('Content-Length', String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  const obj = await env.VIDEOS.get(key);
  if (!obj) return new Response('Introuvable', { status: 404 });
  headers.set('Content-Length', String(size));
  return new Response(obj.body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Hors formation : on sert le site statique tel quel.
    const f = formationFor(path);
    if (!f) return env.ASSETS.fetch(request);

    // Page de connexion : libre d'accès ; le formulaire y est posté.
    if (path === loginPath(f) || path === `${f.base}/connexion`) {
      if (request.method === 'POST') return handleLogin(f, request, env);
      return privatize(await env.ASSETS.fetch(request));
    }

    if (path === `${f.base}/deconnexion` || path === `${f.base}/deconnexion/`) {
      return redirect(loginPath(f), { 'Set-Cookie': sessionCookie(f, '', 0) });
    }

    const ok = env.SESSION_SECRET
      && (await validToken(f, readCookie(request, f.cookie), env.SESSION_SECRET));

    if (!ok) {
      if (path.startsWith(videoPrefix(f))) return new Response('Accès réservé', { status: 401 });
      const back = safeRedirect(f, path + url.search);
      return redirect(`${loginPath(f)}?redirect=${encodeURIComponent(back)}`);
    }

    if (path.startsWith(videoPrefix(f))) {
      return handleVideo(f, request, env, path.slice(videoPrefix(f).length));
    }

    return privatize(await env.ASSETS.fetch(request));
  },
};
