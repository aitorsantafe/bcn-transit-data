import fs from 'node:fs';
import path from 'node:path';

const RODALIES_RSS = 'https://www.gencat.cat/rodalies/incidencies_rodalies_rss_ca_ES.xml';
const ATM_GRAN_VIA = 'https://www.atm.cat/w/ndp-final-2a-fase-gran-via';

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'bcn-transit-data-check-cuts/1.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return await res.text();
}

function setOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  const delim = `EOF_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(out, `${name}<<${delim}\n${value}\n${delim}\n`);
}

async function main() {
  const segDoc = JSON.parse(fs.readFileSync(path.resolve('affectedSegments.json'), 'utf8'));
  const configuredLines = new Set((segDoc.segments || []).map((s) => String(s.line || '').toUpperCase()));
  const issues = [];

  try {
    const rss = await fetchText(RODALIES_RSS);
    const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
    const mentionedLines = new Set();
    for (const item of items) {
      const title = (item.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '');
      const desc = (item.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '');
      const full = `${title} ${desc}`;
      if (/(tall|sense servei|transport alternatiu|bus alternatiu|interrupci)/i.test(full)) {
        for (const lm of full.matchAll(/\b(RL?\d{1,2})\b/gi)) {
          mentionedLines.add(lm[1].toUpperCase());
        }
      }
    }
    const missingFromJson = [...mentionedLines].filter((l) => !configuredLines.has(l));
    if (missingFromJson.length > 0) {
      issues.push(`Rodalies RSS menciona talls/servei alternatiu a línies no presents a affectedSegments.json: ${missingFromJson.join(', ')}`);
    }
  } catch (err) {
    issues.push(`Error consultant Rodalies RSS (${RODALIES_RSS}): ${err.message}`);
  }

  try {
    const atmHtml = await fetchText(ATM_GRAN_VIA);
    const hasTramRef = /T5|T6|Gl[oò]ries|Can Jaumandreu/i.test(atmHtml);
    if (!hasTramRef) {
      issues.push(`La nota d'ATM (${ATM_GRAN_VIA}) ja no conté referències a T5/T6/Glòries/Can Jaumandreu.`);
    }
  } catch (err) {
    issues.push(`Error consultant ATM (${ATM_GRAN_VIA}): ${err.message}`);
  }

  const hasDiff = issues.length > 0;
  setOutput('has_diff', hasDiff ? 'true' : 'false');
  setOutput('report', hasDiff ? issues.map((x) => `- ${x}`).join('\n') : 'Sense diferències detectades.');
  console.log(hasDiff ? `DIFFS FOUND:\n${issues.join('\n')}` : 'OK: No cut differences detected.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
