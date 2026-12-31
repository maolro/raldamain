// POST /api/tablero/tunnel  {code, name, install}  →  {host, url, token}
//
// The internet link of the Tablero app that other GMs run on their own computers
// (tools/tablero_app.py, tools/tablero_share.py): each GM gets a Cloudflare Tunnel of their
// own, made here with raldamain.com's Cloudflare account, at https://tablero-<name>.raldamain.com.
// The app only receives the tunnel's token (it can run that tunnel and nothing else) and runs
// `cloudflared tunnel run` with it. Free: tunnels and their DNS records cost nothing.
//
//   code     an invite code: one of TABLERO_CODES (you give them to the GMs you choose;
//            removing a code stops new links, the ones already made keep working)
//   name     the address they want: tablero-<name>.raldamain.com (first come, first served)
//   install  a random secret of that app, kept on its computer: the same app asking again gets
//            the same link back (its DNS record's comment holds a hash of it), never someone else's
//
// (one level under raldamain.com, not <name>.tablero.raldamain.com: the free certificate covers
// *.raldamain.com only)
//
// Settings (Cloudflare Pages → Settings → Variables and Secrets):
//   CF_API_TOKEN    secret. An API token with  Account · Cloudflare Tunnel · Edit  and
//                   Zone · DNS · Edit (raldamain.com)
//   CF_ACCOUNT_ID   the account's id
//   CF_ZONE_ID      raldamain.com's zone id
//   TABLERO_CODES   secret. The invite codes, separated by commas
//   TABLERO_DOMAIN  optional (raldamain.com)
//
// To take a link away: delete its tunnel (Zero Trust → Networks → Tunnels, «tablero-<name>»)
// and its DNS record.

const CF = 'https://api.cloudflare.com/client/v4';
const PORT = 5179;   // the app's port (tools/tablero.py)
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,26}[a-z0-9])?$/;
const INSTALL = /^[A-Za-z0-9_-]{20,100}$/;
const RESERVED = new Set(['www', 'api', 'admin', 'mail', 'tablero', 'raldamain', 'gm', 'test', 'demo']);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

async function cf(env, method, path, body) {
  const r = await fetch(CF + path, {
    method,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.success) {
    const why = (d.errors || []).map(e => e.message).join('; ') || `HTTP ${r.status}`;
    throw new HttpError(502, `Cloudflare no lo aceptó: ${why}`);
  }
  return d.result;
}

async function hash(text) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

/** a === b, in a time that doesn't tell how much of it matched */
function same(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function claim(env, body) {
  const { CF_ACCOUNT_ID: acct, CF_ZONE_ID: zone } = env;
  if (!env.CF_API_TOKEN || !acct || !zone) throw new HttpError(503, 'El servicio de enlaces de raldamain.com no está configurado todavía.');
  const code = String(body.code || '').trim(), install = String(body.install || '');
  const name = String(body.name || '').trim().toLowerCase();
  const codes = String(env.TABLERO_CODES || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!code || !codes.some(c => same(c, code))) throw new HttpError(403, 'Ese código de invitación no es válido.');
  if (!INSTALL.test(install)) throw new HttpError(400, 'Falta la identificación de la app.');
  const owner = 'tablero:' + await hash(install);
  const domain = env.TABLERO_DOMAIN || 'raldamain.com';

  // this app already has its link: the same one again (whatever name it asks for now)
  let rec = (await cf(env, 'GET', `/zones/${zone}/dns_records?type=CNAME&comment.exact=${encodeURIComponent(owner)}`))[0];
  if (!rec) {
    if (!NAME.test(name) || RESERVED.has(name)) throw new HttpError(400, 'Ese nombre no sirve: de 1 a 28 letras sin tildes, números o guiones.');
    const host = `tablero-${name}.${domain}`;
    const taken = await cf(env, 'GET', `/zones/${zone}/dns_records?name.exact=${encodeURIComponent(host)}`);
    if (taken.length) throw new HttpError(409, `${host} ya es de otro GM: elige otro nombre.`);
    const tname = `tablero-${name}`;
    // (one left by an earlier try that failed halfway: used again)
    let t = (await cf(env, 'GET', `/accounts/${acct}/cfd_tunnel?name=${encodeURIComponent(tname)}&is_deleted=false`))[0];
    if (!t) t = await cf(env, 'POST', `/accounts/${acct}/cfd_tunnel`, { name: tname, config_src: 'cloudflare' });
    await cf(env, 'PUT', `/accounts/${acct}/cfd_tunnel/${t.id}/configurations`, {
      config: { ingress: [{ hostname: host, service: `http://localhost:${PORT}` }, { service: 'http_status:404' }] },
    });
    rec = await cf(env, 'POST', `/zones/${zone}/dns_records`, {
      type: 'CNAME', name: host, content: `${t.id}.cfargotunnel.com`, proxied: true, ttl: 1, comment: owner,
    });
  }
  const tid = String(rec.content || '').replace(/\.cfargotunnel\.com$/, '');
  const token = await cf(env, 'GET', `/accounts/${acct}/cfd_tunnel/${tid}/token`);
  return { host: rec.name, url: `https://${rec.name}`, token };
}

export async function onRequestPost(ctx) {
  try {
    const body = await ctx.request.json().catch(() => ({}));
    return json(await claim(ctx.env, body || {}));
  } catch (e) {
    return json({ error: e.message || 'error' }, e.status || 500);
  }
}

export async function onRequest() {
  return json({ error: 'POST {code, name, install}' }, 405);
}
