// Sammler für das TAD Radar (tadpolebase.xyz/radar): ein Radar für kleine, aufstrebende Token bis 500.000 Dollar Marktwert.
// Läuft als GitHub-Aktion alle 5 Minuten, holt frei verfügbare Marktdaten und legt sie als Dateien im Zweig "daten" ab.
// Quellen: DEX Screener (Markt, Auftritt) und GeckoTerminal (Trends je Chain, Käufer und Verkäufer, Halterzahlen).
// Hier stehen keine Geheimnisse und keine privaten Daten. Bewertet wird nicht hier, sondern im Dienst der Website.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';

const KETTEN = { eth: 'ethereum', base: 'base', solana: 'solana', bsc: 'bsc', arbitrum: 'arbitrum', optimism: 'optimism', polygon_pos: 'polygon', avax: 'avalanche', unichain: 'unichain', soneium: 'soneium', ink: 'ink', robinhood: 'robinhood', megaeth: 'megaeth' };
const NETZE = Object.keys(KETTEN);
const GT = 'https://api.geckoterminal.com/api/v2';
const TAG = 864e5, BEHALTEN_TAGE = 7, COINS_JE_KETTE = 60, HALTER_JE_LAUF = 5;
const MAX_WERT = 500000;   // Obergrenze Marktwert in Dollar: größere Coins gehören nicht ins Radar
const MIN_LIQ = 2000;      // darunter ist ein Pool praktisch leer
const jetzt = Date.now();
const warte = (ms) => new Promise((r) => setTimeout(r, ms));
const klein = (n, tok) => (n === 'solana' ? tok : String(tok).toLowerCase());
const spur = {};
const merk = (quelle, status) => { const k = quelle + ' ' + status; spur[k] = (spur[k] || 0) + 1; };

async function json(url, quelle, versuche, ms) {
  for (let versuch = 0; versuch < (versuche || 2); versuch++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'tadpole-radar-sammler (+https://tadpolebase.xyz/radar/)' }, signal: AbortSignal.timeout(ms || 12000) });
      merk(quelle, r.status);
      if (r.ok) return await r.json();
      if (r.status === 404) return null;
      await warte(r.status === 429 ? 6000 : 1500);
    } catch (e) { merk(quelle, 'keine Antwort'); await warte(1500); }
  }
  return null;
}
let dsPech = 0;
async function ds(pfad) {
  if (dsPech >= 3) return null;
  const j = await json('https://api.dexscreener.com/' + pfad, 'dexscreener', 1, 8000);
  dsPech = j ? 0 : dsPech + 1;
  if (dsPech === 3) merk('dexscreener', 'für diese Runde abgeschaltet');
  return j;
}
let letzterGt = 0;
async function gt(pfad) { const rest = 4000 - (Date.now() - letzterGt); if (rest > 0) await warte(rest); letzterGt = Date.now(); return json(GT + pfad, 'geckoterminal'); }

function ausGt(n, p) {
  const a = p.attributes, id = p.relationships.base_token.data.id || '';
  const tok = klein(n, id.startsWith(n + '_') ? id.slice(n.length + 1) : id.split('_').slice(1).join('_'));
  return { n, d: KETTEN[n], tok, pool: a.address, quelle: 'gt', name: String(a.name || '').slice(0, 40), dex: String(p.relationships.dex.data.id || '').replace(/_/g, '-'),
    liq: +a.reserve_in_usd || 0, fdv: +a.fdv_usd || 0, mc: a.market_cap_usd ? +a.market_cap_usd : null, erstellt: a.pool_created_at || null,
    chg: a.price_change_percentage || {}, vol: a.volume_usd || {}, tx: { h24: (a.transactions || {}).h24 || {}, h1: (a.transactions || {}).h1 || {} } };
}
function ausDs(n, ps) {
  ps.sort((x, y) => ((y.liquidity && y.liquidity.usd) || 0) - ((x.liquidity && x.liquidity.usd) || 0));
  const p = ps[0], t = p.txns || {}, alt = Math.min(...ps.map((x) => x.pairCreatedAt || Infinity));
  return { n, d: KETTEN[n], tok: klein(n, p.baseToken.address), pool: p.pairAddress, quelle: 'ds',
    name: (p.baseToken.symbol + ' / ' + ((p.quoteToken && p.quoteToken.symbol) || '?')).slice(0, 40), sym: p.baseToken.symbol, voll: p.baseToken.name,
    dex: String(p.dexId || '') + (p.labels && p.labels[0] ? '-' + p.labels[0] : ''),
    liq: (p.liquidity && p.liquidity.usd) || 0, liqAlle: ps.reduce((s, x) => s + ((x.liquidity && x.liquidity.usd) || 0), 0), fdv: p.fdv || 0, mc: p.marketCap || null,
    erstellt: isFinite(alt) ? new Date(alt).toISOString() : null, chg: p.priceChange || {}, vol: p.volume || {},
    tx: { h24: { buys: (t.h24 || {}).buys || 0, sells: (t.h24 || {}).sells || 0 }, h1: { buys: (t.h1 || {}).buys || 0, sells: (t.h1 || {}).sells || 0 } }, pools: ps.length,
    info: p.info ? { bild: !!p.info.imageUrl, web: (p.info.websites || []).map((w) => w.url).slice(0, 1), soc: (p.info.socials || []).map((s) => [s.type, s.url]) } : null };
}

const lies = (datei, sonst) => { try { return JSON.parse(readFileSync(datei, 'utf8')); } catch (e) { return sonst; } };
const stand = lies('alt/stand.json', {});   // je Chain: Token -> { gesehen, gt, gtZeit, liq }
const saat = lies('saat.json', {});
const runde = Math.floor(jetzt / 300000);

// 1. neue Kandidaten von DEX Screener (frische Profile, beworbene Coins)
const fund = {}, rueck = {}; NETZE.forEach((n) => { rueck[KETTEN[n]] = n; });
for (const pfad of ['token-profiles/latest/v1', 'token-boosts/top/v1']) {
  const j = await ds(pfad);
  (Array.isArray(j) ? j : []).forEach((x) => { const n = rueck[x.chainId]; if (n && x.tokenAddress) (fund[n] = fund[n] || []).push(klein(n, x.tokenAddress)); });
}

mkdirSync('aus', { recursive: true });
const bericht = { zeit: jetzt, ketten: {} }, alle = [];
for (const n of NETZE) {
  const kette = stand[n] || (stand[n] = {});
  // 2. Trends und neue Pools von GeckoTerminal
  const trend = {};
  const t = await gt('/networks/' + n + '/trending_pools?page=1');
  ((t && t.data) || []).slice(0, 20).forEach((p) => { const m = ausGt(n, p); if (!trend[m.tok]) trend[m.tok] = m; });
  const neu = await gt('/networks/' + n + '/new_pools?page=1'); ((neu && neu.data) || []).slice(0, 20).forEach((p) => { const m = ausGt(n, p); if (!trend[m.tok]) trend[m.tok] = m; });
  // 3. Markt und Auftritt für alle bekannten Coins von DEX Screener
  const kennt = [...new Set(Object.keys(kette).concat(Object.keys(kette).length ? [] : saat[n] || [], Object.keys(trend), fund[n] || []))].slice(0, 120);
  const markt = {};
  for (let i = 0; i < kennt.length; i += 30) {
    const antwort = await ds('tokens/v1/' + KETTEN[n] + '/' + kennt.slice(i, i + 30).join(','));
    const je = {};
    (Array.isArray(antwort) ? antwort : []).forEach((p) => { const a = p.baseToken && klein(n, p.baseToken.address); if (a) (je[a] = je[a] || []).push(p); });
    Object.values(je).forEach((ps) => { const m = ausDs(n, ps); markt[m.tok] = m; });
    await warte(300);
  }
  // Ersatz, wenn DEX Screener nicht antwortet: bekannte Pools direkt bei GeckoTerminal abfragen, Auftritt aus dem letzten Stand
  const offen = Object.keys(kette).filter((tok) => !markt[tok] && !trend[tok] && kette[tok].pool);
  if (dsPech >= 3) for (let i = 0; i < Math.min(offen.length, 60); i += 30) {
    const j = await gt('/networks/' + n + '/pools/multi/' + offen.slice(i, i + 30).map((tok) => kette[tok].pool).join(','));
    ((j && j.data) || []).forEach((p) => { const m = ausGt(n, p); if (kette[m.tok]) markt[m.tok] = m; });
  }
  // GeckoTerminal ergänzt Käufer, Verkäufer und Händler; kennt DEX Screener den Coin nicht, zählt der GeckoTerminal-Stand
  Object.values(trend).forEach((g) => { const m = markt[g.tok]; if (m && m.quelle === 'ds') { if (g.tx.h24 && g.tx.h24.buyers != null) m.tx = g.tx; m.trend = 1; } else { g.trend = 1; markt[g.tok] = g; } });
  // Coins ohne frische Angaben von DEX Screener behalten Symbol, Name und Auftritt aus dem letzten Stand
  Object.values(markt).forEach((m) => { const e = kette[m.tok]; if (m.quelle === 'ds') return; if (e && e.merk) Object.assign(m, e.merk); else if (!m.sym) m.sym = String(m.name || '').split(' / ')[0]; });
  // nur kleine Coins: Marktwert bekannt und höchstens 500.000 Dollar, Pool nicht leer
  Object.keys(markt).forEach((tok) => { const m = markt[tok], wert = m.mc || m.fdv || 0, liq = m.liqAlle || m.liq || 0; if (!(wert > 0 && wert <= MAX_WERT) || liq < MIN_LIQ) delete markt[tok]; });
  // 4. Bestand pflegen: lebendig ist, wer Handel oder nennenswerte Liquidität hat
  Object.values(markt).forEach((m) => { const e = kette[m.tok] || (kette[m.tok] = {}); const liq = m.liqAlle || m.liq || 0; e.liq = liq; if (m.pool) e.pool = m.pool; if (m.quelle === 'ds') e.merk = { sym: m.sym, voll: m.voll, info: m.info, pools: m.pools }; if (!e.gesehen || m.trend || (m.vol && +m.vol.h24 > 100) || liq > 5000) e.gesehen = jetzt; });
  Object.keys(kette).forEach((tok) => { if (!markt[tok] || jetzt - kette[tok].gesehen > BEHALTEN_TAGE * TAG) delete kette[tok]; });
  Object.keys(kette).sort((a, b) => (kette[b].liq || 0) - (kette[a].liq || 0)).slice(COINS_JE_KETTE).forEach((tok) => delete kette[tok]);
  Object.keys(kette).forEach((tok) => alle.push({ n, tok, e: kette[tok], m: markt[tok] }));
  bericht.ketten[n] = Object.keys(kette).length;
}

// 5. Halterzahlen für die Coins mit dem ältesten Stand
const faellig = alle.filter((x) => !x.e.gtZeit || jetzt - x.e.gtZeit > TAG).sort((a, b) => (a.e.gtZeit || 0) - (b.e.gtZeit || 0) || (b.e.liq || 0) - (a.e.liq || 0)).slice(0, HALTER_JE_LAUF);
for (const x of faellig) {
  const j = await gt('/networks/' + x.n + '/tokens/' + x.tok + '/info');
  if (j && j.data) { const a = j.data.attributes; x.e.gt = { halter: a.holders || null, kat: a.categories || null, web: a.websites || null, tw: a.twitter_handle || null, tg: a.telegram_handle || null, dc: a.discord_url || null, honey: a.is_honeypot, mint: a.mint_authority, freeze: a.freeze_authority }; x.e.gtZeit = jetzt; }
  else if (spur['geckoterminal 404']) { x.e.gt = { leer: true }; x.e.gtZeit = jetzt; }
}

// 6. Dateien schreiben: je Chain eine Marktdatei, dazu Bestand und Bericht
for (const n of NETZE) {
  const zeilen = alle.filter((x) => x.n === n).map((x) => Object.assign({}, x.m, x.e.gt ? { gt: x.e.gt, gtZeit: x.e.gtZeit } : {}));
  writeFileSync('aus/markt-' + n + '.json', JSON.stringify({ zeit: jetzt, coins: zeilen }));
}
bericht.spur = spur; bericht.halter = faellig.length; bericht.dauer = Math.round((Date.now() - jetzt) / 1000);
writeFileSync('aus/stand.json', JSON.stringify(stand));
writeFileSync('aus/bericht.json', JSON.stringify(bericht, null, 1));
writeFileSync('aus/README.md', '# Daten für das TAD Radar\n\nAutomatisch erzeugt, letzter Lauf ' + new Date(jetzt).toISOString() + '. Nicht von Hand ändern.\n');
console.log(JSON.stringify(bericht));
if (!alle.length) { console.error('keine Coins gesammelt, alter Stand bleibt stehen'); process.exit(1); }
