// Coleta diária de estatísticas (GoatCounter + Microsoft Clarity) para o hub /insights.
// Roda no GitHub Actions. Os dados são salvos criptografados (AES-GCM + PBKDF2) em insights/data.enc,
// então ficam ilegíveis no repositório público; só a página do hub, com a senha, consegue abrir.
//
// Variáveis de ambiente (segredos do GitHub):
//   GOATCOUNTER_TOKEN  token de API do GoatCounter (permissão de leitura de estatísticas)
//   CLARITY_TOKEN      token de API do Clarity (Exportação de dados)
//   HUB_PASSWORD       senha para abrir o hub
//   GOATCOUNTER_SITE   opcional, padrão "jonatasvalcacio"
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { webcrypto as crypto } from 'node:crypto';

const OUT = 'insights/data.enc';
const SITE = process.env.GOATCOUNTER_SITE || 'jonatasvalcacio';
const GC_TOKEN = process.env.GOATCOUNTER_TOKEN || '';
const CL_TOKEN = process.env.CLARITY_TOKEN || '';
const PASSWORD = process.env.HUB_PASSWORD || '';
const START = '2026-11-10'; // início do portfólio
const ITER = 210000;

if (!PASSWORD) { console.error('HUB_PASSWORD não definido.'); process.exit(1); }

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = buf => Buffer.from(buf).toString('base64');
const unb64 = s => new Uint8Array(Buffer.from(s, 'base64'));
async function key(salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(PASSWORD), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encrypt(obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(salt), enc.encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, iter: ITER, salt: b64(salt), iv: b64(iv), data: b64(ct) });
}
async function decrypt(txt) {
  const o = JSON.parse(txt);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(o.iv) }, await key(unb64(o.salt)), unb64(o.data));
  return JSON.parse(dec.decode(pt));
}

const today = new Date().toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const errors = [];

async function gc(path, params = {}) {
  const u = new URL(`https://${SITE}.goatcounter.com/api/v0/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: `Bearer ${GC_TOKEN}`, 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`GoatCounter ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  await sleep(400);
  return r.json();
}
async function clarity(params = {}) {
  const u = new URL('https://www.clarity.ms/export-data/api/v1/project-live-insights');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: `Bearer ${CL_TOKEN}`, 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`Clarity ${u.search}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// estado anterior (para acumular o histórico do Clarity, que só libera os últimos dias)
let state = { clarity: {} };
try { state = await decrypt(await readFile(OUT, 'utf8')); state.clarity ||= {}; }
catch (e) { if (e.code !== 'ENOENT') errors.push('Não foi possível abrir os dados anteriores (senha trocada?). Começando do zero.'); }

if (GC_TOKEN) {
  const range = { start: START, end: today };
  const g = { fetchedAt: new Date().toISOString(), range };
  const steps = [
    ['hits', async () => {
      // pagina com cuidado: se uma página extra falhar, mantém o que já veio
      const all = [];
      for (let page = 0; page < 5; page++) {
        const ids = all.map(h => h.path_id ?? h.id).filter(v => v != null);
        if (page > 0 && !ids.length) break;
        let r;
        const q = { ...range, limit: 100, ...(ids.length ? { exclude_paths: ids.join(',') } : {}) };
        try { r = await gc('stats/hits', { ...q, daily: 'true' }).catch(() => gc('stats/hits', q)); }
        catch (e) { if (page === 0) throw e; errors.push('Paginação de hits interrompida: ' + (e.message || e)); break; }
        all.push(...(r.hits || []));
        if (!r.more) break;
      }
      return all;
    }],
    ['refs', () => gc('stats/toprefs', { ...range, limit: 50 })],
    ['browsers', () => gc('stats/browsers', { ...range, limit: 20 })],
    ['systems', () => gc('stats/systems', { ...range, limit: 20 })],
    ['sizes', () => gc('stats/sizes', { ...range, limit: 20 })],
    ['locations', () => gc('stats/locations', { ...range, limit: 30 })],
    ['campaigns', () => gc('stats/campaigns', { ...range, limit: 30 })],
  ];
  for (const [name, fn] of steps) {
    try { g[name] = await fn(); }
    catch (e) {
      errors.push(String(e.message || e));
      if (state.gc && state.gc[name]) { g[name] = state.gc[name]; g.stale = [...(g.stale || []), name]; } // mantém o último dado bom
    }
  }
  state.gc = g;
} else errors.push('GOATCOUNTER_TOKEN não definido.');

if (CL_TOKEN) {
  const day = {};
  try { day.overall = await clarity({ numOfDays: 1 }); } catch (e) { errors.push(String(e.message || e)); }
  try { day.device = await clarity({ numOfDays: 1, dimension1: 'Device' }); } catch (e) { errors.push(String(e.message || e)); }
  if (day.overall || day.device) {
    const prev = state.clarity[today] || {};
    state.clarity[today] = { fetchedAt: new Date().toISOString(), overall: day.overall || prev.overall, device: day.device || prev.device };
  }
} else errors.push('CLARITY_TOKEN não definido.');

state.updatedAt = new Date().toISOString();
state.errors = errors;
await mkdir('insights', { recursive: true });
await writeFile(OUT, await encrypt(state));
console.log('Dados atualizados.', errors.length ? `Avisos: ${errors.length}` : '');
for (const e of errors) console.warn(' -', e);
