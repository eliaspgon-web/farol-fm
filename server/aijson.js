// Lê a resposta da IA e extrai o JSON com tolerância:
// junta todos os blocos de texto, remove cercas ```json, e conserta quebras de linha cruas dentro de strings.
function fixRawNewlines(s) {
  let out = '', inStr = false, esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') continue;
      if (ch === '\t') { out += '\\t'; continue; }
      if (ch < ' ') { out += ' '; continue; }
      out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

function parseAIJson(j) {
  const txt = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (!txt) throw new Error('A IA respondeu vazio' + (j.stop_reason ? ` (${j.stop_reason})` : ''));
  const clean = txt.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = clean.indexOf('{'); const b = clean.lastIndexOf('}');
  if (a < 0 || b <= a) {
    throw new Error(j.stop_reason === 'max_tokens'
      ? 'A resposta da IA ficou longa demais e foi cortada. Tente de novo.'
      : 'A IA não respondeu no formato esperado. Tente de novo.');
  }
  const body = clean.slice(a, b + 1);
  try { return JSON.parse(body); } catch { return JSON.parse(fixRawNewlines(body)); }
}

module.exports = { parseAIJson };
