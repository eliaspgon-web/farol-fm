// Postagem automática da Farol FM: lê as fontes cadastradas (RSS/Atom autodetectado ou a página de notícias),
// escreve a matéria com palavras próprias pela IA (quando há chave) e publica com crédito e link da fonte.
// Mesmo motor do Crentes News, adaptado ao banco de documentos da Farol.
const Parser = require('rss-parser');
const cheerio = require('cheerio');
const { parseAIJson } = require('./aijson');

const UA = 'Mozilla/5.0 (compatible; FarolFMBot/1.0; +https://farolradiotv.com.br)';
const IMG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const parser = new Parser({
  timeout: 20000, headers: { 'User-Agent': UA },
  customFields: { item: [['media:content', 'media', { keepArray: true }], ['media:thumbnail', 'thumb'], ['content:encoded', 'encoded']] },
});

const FONTES_PADRAO = [
  { nome: 'Fuxico Gospel', url: 'https://www.fuxicogospel.com.br/', categoria: 'Música Gospel' },
  { nome: 'Portas Abertas', url: 'https://portasabertas.org.br/noticias/cristaos-perseguidos/', categoria: 'Missões' },
  { nome: 'Comunhão', url: 'https://comunhao.com.br/', categoria: 'Igreja' },
  { nome: 'Folha Gospel', url: 'https://folhagospel.com/', categoria: 'Mundo Cristão' },
];

let ctx = null; // { all, get, put, del, uid, aoPublicar }
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#8217;/g, '’').replace(/&#82(20|21);/g, '"').replace(/&#8211;/g, '–').replace(/\s+/g, ' ').trim();
// título/resumo com cara de código (CSS, JS, HTML) nunca é publicado
const pareceCodigo = (t) => /@media|@font-face|@import|[{}]|;\s*[a-z-]+\s*:|\b(min|max)-(device-)?(width|height|pixel-ratio)\b|-webkit-|function\s*\(|=>|<\/?[a-z]|\bvar\(--|!important|\.[a-z][\w-]*\s*\{|https?:\/\/\S+$/i.test(String(t || ''));
const tituloOk = (t) => { t = String(t || '').trim(); return t.length >= 15 && t.length <= 220 && !pareceCodigo(t) && /[a-zà-ú]{3}/i.test(t); };
const limpaTitulo = (t, nomeFonte) => { let x = stripHtml(t).replace(/\s*[|–—-]\s*[^|–—-]{2,40}$/, (m) => (nomeFonte && m.toLowerCase().includes(String(nomeFonte).toLowerCase().split(' ')[0]) ? '' : m)).trim(); return x; };
const textoDoLink = ($, a) => { const c = $(a).clone(); c.find('style,script,noscript,svg,template,img,picture').remove(); const h = c.find('h1,h2,h3,h4').first().text(); return stripHtml(h || c.text() || $(a).attr('title') || $(a).attr('aria-label') || ''); };
const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s);
const conf = () => ctx.get('secrets', 'importador') || {};
const iaKey = () => conf().iaKey || process.env.ANTHROPIC_API_KEY || '';

// ---------- robots.txt (cache de 12h) ----------
const robotsCache = new Map();
async function allowed(url) {
  const u = new URL(url); const c = robotsCache.get(u.origin);
  let rules = c && Date.now() - c.t < 12 * 3600e3 ? c.rules : null;
  if (!rules) {
    rules = [];
    try {
      const r = await fetch(u.origin + '/robots.txt', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        let applies = false;
        for (const raw of (await r.text()).split('\n')) {
          const line = raw.replace(/#.*/, '').trim(); const [k, ...v] = line.split(':'); const val = v.join(':').trim();
          if (/^user-agent$/i.test(k)) applies = val === '*' || /farolfm/i.test(val);
          else if (applies && /^disallow$/i.test(k) && val) rules.push(val);
        }
      }
    } catch { /* sem robots = liberado */ }
    robotsCache.set(u.origin, { t: Date.now(), rules });
  }
  return !rules.some((p) => (u.pathname + u.search).startsWith(p.replace(/\*.*$/, '')));
}
async function fetchText(url) {
  if (!(await allowed(url))) throw new Error(`bloqueado pelo robots.txt de ${new URL(url).host}`);
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} em ${url}`);
  return { text: await r.text(), url: r.url, type: r.headers.get('content-type') || '' };
}
const abs = (href, base) => { try { return new URL(href, base).href; } catch { return null; } };

// ---------- descoberta do feed ----------
async function discoverFeed(siteUrl) {
  try {
    const { text, url, type } = await fetchText(siteUrl);
    if (/xml|rss|atom/.test(type) || /^\s*<\?xml|<rss|<feed/i.test(text.slice(0, 500))) return siteUrl;
    const $ = cheerio.load(text);
    const link = $('link[rel="alternate"][type*="rss"], link[rel="alternate"][type*="atom"]').first().attr('href');
    if (link) return abs(link, url);
  } catch { /* segue tentando */ }
  const u = new URL(siteUrl);
  const tries = [siteUrl.replace(/\/?$/, '/feed/'), `${u.origin}/feed/`, `${u.origin}/rss`, `${u.origin}/rss.xml`, `${u.origin}/feed.xml`];
  for (const t of [...new Set(tries)]) {
    try { if (!(await allowed(t))) continue; const f = await parser.parseURL(t); if (f.items?.length) return t; } catch { /* próximo */ }
  }
  return null;
}

// ---------- itens ----------
function imageFromItem(it) {
  if (it.enclosure?.url && /image|jpe?g|png|webp/i.test(it.enclosure.type || it.enclosure.url)) return it.enclosure.url;
  const m = (it.media || []).find((x) => x?.$?.url); if (m) return m.$.url;
  if (it.thumb?.$?.url) return it.thumb.$.url;
  const mm = (it.encoded || it.content || '').match(/<img[^>]+src=["']([^"']+)["']/i); return mm ? mm[1] : null;
}
async function itemsFromFeed(feedUrl, max) {
  if (!(await allowed(feedUrl))) throw new Error('feed bloqueado pelo robots.txt');
  const f = await parser.parseURL(feedUrl);
  return f.items.slice(0, max).map((it) => ({
    title: stripHtml(it.title || ''), link: it.link, _modo: 'rss', date: it.isoDate || it.pubDate,
    excerpt: stripHtml(String(it.contentSnippet || it.summary || it.content || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '')), image: imageFromItem(it),
    tags: (it.categories || []).filter((x) => typeof x === 'string').slice(0, 5).join(', '),
  }));
}
async function itemsFromHtml(listUrl, max) {
  const { text, url } = await fetchText(listUrl);
  const $ = cheerio.load(text); const base = new URL(url); const seen = new Set(); const out = [];
  $('a[href]').each((_, a) => {
    const href = abs($(a).attr('href'), url); if (!href) return;
    const u = new URL(href); u.hash = ''; u.search = ''; const h = u.href;
    if (u.host !== base.host || seen.has(h)) return;
    const last = u.pathname.replace(/\/$/, '').split('/').pop() || '';
    if (!u.pathname.startsWith(base.pathname.replace(/\/?$/, '/')) && base.pathname !== '/') return;
    if ((last.match(/-/g) || []).length < 3 || h === base.href) return;
    if (/\/(tag|categoria|category|autor|author|page)\//.test(u.pathname)) return;
    seen.add(h); const tt = textoDoLink($, a); out.push({ link: h, title: tituloOk(tt) ? tt : '' });
  });
  return out.slice(0, max);
}

// ---------- página da matéria: título, resumo, fotos e texto de referência ----------
const BAD_IMG = /(logo|favicon|sprite|placeholder|default|avatar|icon|blank|pixel|banner-?ads?|gravatar|1x1)[^/]*$/i;
function findImages($, base, meta) {
  const out = [];
  const add = (u) => { const h = u && abs(String(u).trim().split(/\s+/)[0], base); if (h && /^https?:/.test(h) && !BAD_IMG.test(h.split('?')[0]) && !out.includes(h)) out.push(h); };
  add(meta('og:image:secure_url')); add(meta('og:image')); add(meta('og:image:url')); add(meta('twitter:image')); add(meta('twitter:image:src'));
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const walk = (o) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(walk);
        const im = o.image || o.thumbnailUrl; if (typeof im === 'string') add(im); else if (Array.isArray(im)) im.forEach((x) => add(typeof x === 'string' ? x : x && x.url)); else if (im && im.url) add(im.url);
        Object.values(o).forEach(walk); };
      walk(JSON.parse($(el).contents().text()));
    } catch { /* JSON-LD inválido */ }
  });
  $('article img, .entry-content img, .post-content img, main img, figure img').slice(0, 8).each((_, el) => {
    const $e = $(el); const w = +($e.attr('width') || 0); if (w && w < 300) return;
    add($e.attr('data-src') || $e.attr('data-lazy-src') || $e.attr('data-original') || ($e.attr('srcset') || '').split(',').pop() || $e.attr('src'));
  });
  return out;
}
function extractBody($) {
  let best = '';
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const walk = (o) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(walk); if (typeof o.articleBody === 'string' && o.articleBody.length > best.length) best = o.articleBody; Object.values(o).forEach(walk); };
      walk(JSON.parse($(el).contents().text()));
    } catch { /* JSON-LD inválido */ }
  });
  $('script,style,nav,header,footer,aside,form,figure,.share,.related,.comments,.newsletter,.ads,[class*="sidebar"],[class*="relacionad"]').remove();
  let bestBlock = '', bestLen = 0;
  $('article, main, [itemprop="articleBody"], .entry-content, .post-content, .td-post-content, .materia, .content, .post, #content, body').each((_, el) => {
    const ps = $(el).find('p, h2, h3, li').map((__, p) => $(p).text().replace(/\s+/g, ' ').trim()).get().filter((t, i, arr) => t.length > 35 && arr.indexOf(t) === i);
    const txt = ps.join('\n'); if (txt.length > bestLen) { bestLen = txt.length; bestBlock = txt; }
  });
  const ld = stripHtml(best);
  return (ld.length > bestBlock.length * 0.8 ? ld : bestBlock).slice(0, 12000);
}
async function enrich(item) {
  try {
    const { text } = await fetchText(item.link);
    const $ = cheerio.load(text);
    const meta = (n) => $(`meta[property="${n}"]`).attr('content') || $(`meta[name="${n}"]`).attr('content');
    const daPagina = [meta('og:title'), meta('twitter:title'), $('h1').first().text()].map((x) => limpaTitulo(x || '', item._fonte)).find(tituloOk);
    if (daPagina && (!tituloOk(item.title) || item._modo === 'página')) item.title = daPagina;
    if (!tituloOk(item.title)) item.title = daPagina || '';
    item.excerpt = item.excerpt && item.excerpt.length > 60 && !pareceCodigo(item.excerpt) ? item.excerpt : stripHtml(meta('og:description') || meta('description') || '');
    if (pareceCodigo(item.excerpt)) item.excerpt = '';
    item._imgs = findImages($, item.link, meta);
    item.image = item.image || item._imgs[0] || null;
    item.date = item.date || meta('article:published_time');
    item._paras = extractBody($); // só serve de base para a IA; nunca é publicado
  } catch { /* fica com o que veio do feed */ }
  return item;
}
async function imageWorks(url) {
  if (!/^https:/i.test(url || '') && !process.env.IMPORTADOR_HTTP_OK) return false; // http é bloqueado num site https
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': IMG_UA, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      if (r.ok && /^image\//i.test(r.headers.get('content-type') || '')) return Buffer.from(await r.arrayBuffer()).length >= 8000;
      if (r.status === 404 || r.status === 410) return false;
    } catch { /* tenta de novo */ }
    await new Promise((res) => setTimeout(res, 1500));
  }
  return false;
}
async function bestImage(it) {
  const cands = [...new Set([it.image, ...(it._imgs || [])].filter(Boolean).map((u) => (process.env.IMPORTADOR_HTTP_OK ? u : u.replace(/^http:/i, 'https:'))))];
  for (const u of cands.slice(0, 6)) if (await imageWorks(u)) return u;
  return null;
}

// ---------- matéria própria pela IA ----------
async function escreverComIA(item, categoria) {
  const key = iaKey(); if (!key) return null;
  const base = (item._paras || '').slice(0, 9000);
  const size = base.length > 3000 ? '6 a 9 parágrafos (450 a 750 palavras)' : base.length > 1200 ? '5 a 7 parágrafos (350 a 550 palavras)' : '4 a 6 parágrafos (pelo menos 280 palavras)';
  const ctxTxt = base.length > 1200 ? '' : '\nO material é curto: complete a matéria com contexto geral e explicativo sobre o tema, sempre sem inventar fatos novos sobre o caso.';
  const prompt = `Você é redator do portal cristão Farol FM (Rádio TV Farol). Escreva uma matéria jornalística COMPLETA, em português do Brasil, com ${size}, contando a notícia abaixo com SUAS PRÓPRIAS PALAVRAS.
Regras: não copie frases nem a ordem dos parágrafos da fonte; reescreva tudo com estrutura e vocabulário próprios; mantenha todos os fatos, nomes, números, datas e locais; citações diretas de pessoas podem ser mantidas entre aspas (no máximo duas, curtas); não invente nada além do que está no material; tom informativo, sem opinião; não mencione o nome da fonte no texto (o crédito é inserido à parte); não termine com chamada para ação.${ctxTxt}
Se fizer sentido, use até 2 intertítulos curtos, marcados como linhas iniciadas por "## ".

Editoria: ${categoria || 'Notícias'}
Título original: ${item.title}
Resumo: ${item.excerpt}
Texto de referência:
${base}

Responda somente em JSON: {"titulo": "título próprio, até 90 caracteres", "chapeu": "1 a 3 palavras em maiúsculas sobre o assunto", "resumo": "linha fina de 1 frase", "texto": "parágrafos separados por \\n\\n"}`;
  try {
    const r = await fetch(process.env.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(120000),
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: conf().iaModelo || 'claude-haiku-5-5', max_tokens: 5000, messages: [{ role: 'user', content: prompt }] }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`);
    const p = parseAIJson(j); iaStatus = { ok: true, em: new Date().toISOString() };
    return p.texto ? p : null;
  } catch (e) { console.warn('[importador] IA falhou:', e.message); iaStatus = { ok: false, erro: e.message, em: new Date().toISOString() }; return null; }
}
let iaStatus = null;

// ---------- registro ----------
function log(fonte, msg, novas = 0) {
  const l = ctx.get('importlog', 'main') || { id: 'main', itens: [] };
  l.itens.unshift({ em: new Date().toISOString(), fonte, msg, novas }); l.itens = l.itens.slice(0, 80); ctx.put('importlog', l);
}

// ---------- executa uma fonte ----------
const tentativasSemFoto = new Map();
async function rodarFonte(f, { previa = false } = {}) {
  const max = Math.max(1, Math.min(30, +f.max || 8));
  let items = [], feed = f.feed, modo = 'rss';
  if (!feed) { feed = await discoverFeed(f.url); if (feed && !previa) { f.feed = feed; ctx.put('fontes', f); } }
  if (feed) { try { items = await itemsFromFeed(feed, max); } catch { /* tenta pela página */ } }
  if (!items.length) { items = await itemsFromHtml(f.url, max); modo = 'página'; }
  const jaTem = new Set(ctx.all('posts').map((p) => p.fonteUrl).filter(Boolean));
  const novos = previa ? items : items.filter((it) => it.link && !jaTem.has(it.link) && (tentativasSemFoto.get(it.link) || 0) < 8);
  for (const it of novos) { it._fonte = f.nome; if (modo === 'página') it._modo = 'página'; }
  for (const it of novos) if (!it.image || !it.excerpt || it.excerpt.length < 60 || modo === 'página' || f.reescrever !== false) await enrich(it);
  if (previa) return { feed, modo, itens: novos.slice(0, 6).map(({ title, link, image, excerpt }) => ({ title, link, image, excerpt: truncate(excerpt || '', 200) })) };

  let importadas = 0, semFoto = 0;
  for (const it of novos.reverse()) {
    if (!tituloOk(it.title)) { log(f.nome, 'ignorada (título inválido): ' + truncate(it.link || '', 90)); continue; }
    if (/devocional/i.test(it.title + ' ' + (it.link || ''))) continue; // a Farol tem devocional/versículo próprio
    const img = await bestImage(it);
    if (!img) { semFoto++; tentativasSemFoto.set(it.link, (tentativasSemFoto.get(it.link) || 0) + 1); continue; } // sem foto não publica
    let titulo = it.title, resumo = truncate(it.excerpt || '', 300), corpo = '', chapeu = '', viaIA = false;
    if (f.reescrever !== false) {
      const ia = await escreverComIA(it, f.categoria);
      if (ia) { titulo = ia.titulo || titulo; resumo = ia.resumo || resumo; corpo = ia.texto; chapeu = String(ia.chapeu || '').toUpperCase(); viaIA = true; }
    }
    if (!viaIA) corpo = `${resumo}\n\nA matéria completa está no site ${f.nome} (link abaixo, em “Com informações de”).`; // sem IA: só o resumo; o link vai no crédito
    if (!tituloOk(titulo)) titulo = it.title; // IA devolveu algo estranho: fica o título da fonte
    if (pareceCodigo(resumo)) resumo = '';
    corpo = corpo.split(/\n{2,}/).filter((par) => !pareceCodigo(par) || /^## /.test(par)).join('\n\n');
    if (!corpo.trim()) continue;
    const quando = it.date && !isNaN(Date.parse(it.date)) && Date.parse(it.date) < Date.now() ? new Date(Date.parse(it.date)).toISOString() : new Date().toISOString();
    const post = {
      id: ctx.uid(), tipo: 'Notícia', titulo: truncate(titulo, 140), chapeu: truncate(chapeu, 30), resumo, corpo,
      categoria: f.categoria || 'Mundo Cristão', imagem: img, legenda: `Foto: reprodução / ${f.nome}`,
      fonte: f.nome, fonteUrl: it.link, autor: 'Redação Farol', tags: it.tags || '', data: quando, views: 0,
      status: f.autoPublicar === false ? 'revisao' : 'publicado', origem: 'auto', fonteId: f.id, reescritaIA: viaIA,
    };
    ctx.put('posts', post); importadas++;
    if (post.status === 'publicado') ctx.aoPublicar(post);
  }
  const msg = `${modo === 'rss' ? 'RSS' : 'Página'} — ${items.length} encontradas, ${importadas} novas${semFoto ? `, ${semFoto} aguardando foto` : ''}`;
  f.ultima = new Date().toISOString(); f.status = 'ok: ' + msg; f.importadas = (+f.importadas || 0) + importadas; ctx.put('fontes', f);
  log(f.nome, msg, importadas);
  return { encontradas: items.length, importadas, modo, feed };
}
async function rodarSeguro(f) {
  try { return await rodarFonte(f); } catch (e) {
    f.ultima = new Date().toISOString(); f.status = 'erro: ' + e.message; ctx.put('fontes', f); log(f.nome, 'erro: ' + e.message);
    return { erro: e.message };
  }
}

// ---------- conserto: matérias automáticas que saíram com título/resumo de código ----------
async function consertar() {
  const ruins = ctx.all('posts').filter((p) => p.origem === 'auto' && (!tituloOk(p.titulo) || pareceCodigo(p.resumo)));
  let ok = 0, tiradas = 0;
  for (const p of ruins) {
    let novo = tituloOk(p.titulo) ? p.titulo : '';
    let resumo = pareceCodigo(p.resumo) ? '' : p.resumo;
    if ((!novo || !resumo) && p.fonteUrl) {
      try {
        const { text } = await fetchText(p.fonteUrl); const $ = cheerio.load(text);
        const meta = (n) => $(`meta[property="${n}"]`).attr('content') || $(`meta[name="${n}"]`).attr('content');
        novo = novo || [meta('og:title'), meta('twitter:title'), $('h1').first().text()].map((x) => limpaTitulo(x || '', p.fonte)).find(tituloOk) || '';
        if (!resumo) { const d = stripHtml(meta('og:description') || meta('description') || ''); resumo = pareceCodigo(d) ? '' : truncate(d, 300); }
      } catch { /* site fora do ar: tira do ar */ }
    }
    const corpo = String(p.corpo || '').split(/\n{2,}/).filter((par) => !pareceCodigo(par) || /^## /.test(par)).join('\n\n');
    if (novo) { ctx.put('posts', { ...p, titulo: truncate(novo, 140), resumo, corpo: corpo || resumo }); ok++; }
    else { ctx.put('posts', { ...p, status: 'revisao', resumo, corpo }); tiradas++; }
  }
  if (ok || tiradas) { log('Conserto', `${ok} título(s) corrigido(s)${tiradas ? `, ${tiradas} enviada(s) para revisão` : ''}`); ctx.aoPublicar(); }
  return { ok, tiradas };
}

// ---------- agendador ----------
let rodando = false;
async function tick() {
  if (rodando || conf().ativo === false) return;
  rodando = true;
  try {
    const devidas = ctx.all('fontes').filter((f) => f.ativo !== false && (!f.ultima || Date.now() - Date.parse(f.ultima) >= (+f.intervalo || 30) * 60e3));
    for (const f of devidas) await rodarSeguro(f);
  } finally { rodando = false; }
}
function semear() {
  if (ctx.get('secrets', 'importador-semeado')) return;
  if (!ctx.all('fontes').length) for (const f of FONTES_PADRAO) ctx.put('fontes', { id: ctx.uid(), ...f, ativo: true, intervalo: 30, max: 8, autoPublicar: true, reescrever: true, importadas: 0 });
  ctx.put('secrets', { id: 'importador-semeado', em: new Date().toISOString() });
}
function iniciar(c) {
  ctx = c; semear();
  if (process.env.IMPORTADOR_OFF === '1') return console.log('[importador] desligado por IMPORTADOR_OFF=1');
  setTimeout(() => consertar().catch((e) => console.warn('[importador] conserto:', e.message)), 5000);
  setTimeout(tick, 15000); setInterval(tick, 60e3);
}
const estado = () => ({ ativo: conf().ativo !== false, temIA: !!iaKey(), iaOrigem: conf().iaKey ? 'painel' : process.env.ANTHROPIC_API_KEY ? 'servidor' : '', iaModelo: conf().iaModelo || 'claude-haiku-5-5', ia: iaStatus, rodando });

module.exports = { consertar, pareceCodigo, tituloOk, iniciar, rodarFonte, rodarSeguro, tick, estado, conf };
