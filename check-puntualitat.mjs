import fs from 'node:fs';
import path from 'node:path';

const OFFICIAL_PAGES = [
  { id: 'FGC', url: 'https://transparencia.fgc.cat/es/informacion-publica/planes-y-programas/informes-integrados-de-gestion/' },
  { id: 'TMB', url: 'https://transparencia.tmb.cat/es/transparencia/gestio-i-resultats/qualitat' },
  { id: 'TRAM', url: 'https://www.tram.cat/ca/carta-de-serveis' },
  { id: 'Renfe', url: 'https://grupo.renfe.com/es/ca/govern-i-transparencia/puntualitat-en-els-serveis/puntualitat-als-serveis-de-rodalies' },
];

function setOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  const delim = `EOF_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(out, `${name}<<${delim}\n${value}\n${delim}\n`);
}

async function main() {
  const doc = JSON.parse(fs.readFileSync(path.resolve('puntualitat.json'), 'utf8'));
  const currentYear = String(new Date().getUTCFullYear());
  const changes = [];

  for (const page of OFFICIAL_PAGES) {
    try {
      const res = await fetch(page.url, {
        headers: { 'User-Agent': 'bcn-transit-data-check-puntualitat/1.0' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        changes.push(`${page.id}: HTTP ${res.status} en consultar ${page.url}`);
        continue;
      }
      const html = await res.text();
      if (html.includes(currentYear) && doc.period !== currentYear) {
        changes.push(`${page.id}: la pàgina oficial ja esmenta ${currentYear} (puntualitat.json és de ${doc.period}): ${page.url}`);
      }
    } catch (err) {
      changes.push(`${page.id}: error consultant ${page.url} (${err.message})`);
    }
  }

  setOutput('has_changes', changes.length > 0 ? 'true' : 'false');
  setOutput('report', changes.length > 0 ? changes.map((c) => `- ${c}`).join('\n') : 'Sense canvis detectats.');
  console.log(changes.length > 0 ? `CHANGES:\n${changes.join('\n')}` : 'OK: No punctualitat updates detected.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
