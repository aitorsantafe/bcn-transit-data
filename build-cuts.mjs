import fs from 'node:fs';
import path from 'node:path';

export const SOURCES = {
  rodaliesRss: {
    id: 'rodalies_rss',
    network: 'rodalies',
    url: 'https://www.gencat.cat/rodalies/incidencies_rodalies_rss_ca_ES.xml'
  },
  renfeAlerts: {
    id: 'renfe_alerts',
    network: 'rodalies',
    url: 'https://gtfsrt.renfe.com/alerts.json'
  },
  fgcAvisos: {
    id: 'fgc_avisos',
    network: 'fgc',
    url: 'https://fgc.opendatasoft.com/api/explore/v2.1/catalog/datasets/avisos/records?limit=50'
  },
  atmTram: {
    id: 'atm_tram',
    network: 'tram',
    url: 'https://www.atm.cat/w/ndp-final-2a-fase-gran-via'
  }
};

export function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[-–—|']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function segKey(line, from, to) {
  const a = normalizeText(from);
  const b = normalizeText(to);
  const [x, y] = a <= b ? [a, b] : [b, a];
  return `${String(line || '').toUpperCase()}|${x}|${y}`;
}

const CUT_SIGNAL_RE = /(sense\s+servei|interromp(?:ut|uda)?|tall(?:at|ada)?|susp[eè]s|suspesa|bus\s+alternatiu|servei\s+alternatiu(?:\s+per\s+carretera|\s+en\s+bus)?|transport\s+alternatiu)/i;

export function resolveStopId(lineCode, stationName, linesDoc, stopsDoc) {
  const stopById = new Map((stopsDoc.stops || []).map((s) => [s.id, s]));
  const target = normalizeText(stationName);
  if (!target) return '';
  const upper = String(lineCode || '').toUpperCase();
  const variants = (linesDoc.lines || []).filter((l) => String(l.code || '').toUpperCase() === upper);
  for (const v of variants) {
    for (const sid of (v.stops || [])) {
      const st = stopById.get(sid);
      if (!st) continue;
      const n = normalizeText(st.name);
      if (n === target || (target.length >= 4 && (n.includes(target) || target.includes(n)))) {
        return st.id;
      }
    }
  }
  const network = variants[0]?.network;
  for (const st of (stopsDoc.stops || [])) {
    if (network && st.network !== network) continue;
    const n = normalizeText(st.name);
    if (n === target || (target.length >= 4 && (n.includes(target) || target.includes(n)))) {
      return st.id;
    }
  }
  return '';
}

export function extractAlternative(text) {
  const t = String(text || '');
  if (/(servei\s+alternatiu\s+(?:per\s+carretera|en\s+bus)|bus\s+alternatiu|transport\s+alternatiu|autocar)/i.test(t)) {
    return 'Servei alternatiu en bus';
  }
  const lineAlt = t.match(/(?:mitjan[çc]ant|amb|usar)\s+(?:els\s+(?:trens|serveis)\s+de\s+la\s+l[íi]nia\s+|la\s+l[íi]nia\s+|l[íi]nia\s+)?\b(R\d+[NS]?|RL\d+|T\d+|L\d+)\b/i);
  if (lineAlt) {
    return `Servei alternatiu: ${lineAlt[1].toUpperCase()}`;
  }
  return '';
}

/**
 * Parses a notice text against the official catalog (`linesDoc` + `stopsDoc`).
 * Returns `{ status: 'ignore' | 'cut' | 'ambiguous', cut?, reason? }`.
 */
export function analyzeNotice(notice, linesDoc, stopsDoc) {
  const text = `${notice.title || ''}\n${notice.description || ''}`.trim();
  if (!CUT_SIGNAL_RE.test(text)) {
    return { status: 'ignore' };
  }

  const stopById = new Map((stopsDoc.stops || []).map((s) => [s.id, s]));
  const upper = text.toUpperCase();
  const catalogCodes = new Set((linesDoc.lines || []).map((l) => String(l.code || '').toUpperCase()));

  // Match line codes mentioned in text (e.g. R3, R7, R13, RL4, T5, S1, L1)
  const mentionedCodes = [];
  for (const m of upper.matchAll(/\b(RL?\d{1,2}[NS]?|RG\d{1,2}|RT\d{1,2}|S\d{1,2}|T\d{1,2}|L\d{1,2}[NS]?|FM)\b/g)) {
    const code = m[1].toUpperCase();
    if (catalogCodes.has(code) && !mentionedCodes.includes(code)) {
      mentionedCodes.push(code);
    }
  }

  // Try to match `entre A i B` or `A - B` against stops of the mentioned line(s)
  const rangeMatch = text.match(/entre\s+(?:l['’]estaci[óo]\s+(?:de\s+|d['’])?)?([A-Za-zÀ-ÿ0-9·\s'-]{3,40}?)\s+i\s+(?:l['’]estaci[óo]\s+(?:de\s+|d['’])?)?([A-Za-zÀ-ÿ0-9·\s'-]{3,40}?)(?:\s+(?:del|des|fins|a\s+partir|per|amb|,|\.)|$)/i)
    || text.match(/([A-Za-zÀ-ÿ0-9·\s'-]{3,35}?)\s*[–-]\s*([A-Za-zÀ-ÿ0-9·\s'-]{3,35}?)(?:\s+(?:per|fins|amb|,|\.)|$)/i);

  if (mentionedCodes.length === 1 && rangeMatch) {
    const code = mentionedCodes[0];
    const lineVariants = (linesDoc.lines || []).filter((l) => String(l.code || '').toUpperCase() === code);
    const candA = normalizeText(rangeMatch[1]);
    const candB = normalizeText(rangeMatch[2]);

    const resolveOnVariants = (cand) => {
      for (const variant of lineVariants) {
        for (const sid of (variant.stops || [])) {
          const st = stopById.get(sid);
          if (!st) continue;
          const n = normalizeText(st.name);
          if (n === cand || (cand.length >= 4 && (n.includes(cand) || cand.includes(n)))) {
            return st.name;
          }
        }
      }
      return null;
    };

    const stA = resolveOnVariants(candA);
    const stB = resolveOnVariants(candB);
    if (stA && stB && normalizeText(stA) !== normalizeText(stB)) {
      const fromStopId = resolveStopId(code, stA, linesDoc, stopsDoc);
      const toStopId = resolveStopId(code, stB, linesDoc, stopsDoc);
      return {
        status: 'cut',
        cut: {
          line: code,
          from: stA,
          to: stB,
          fromStopId,
          toStopId,
          alternative: extractAlternative(text),
          source: notice.sourceUrl,
          rawText: text.slice(0, 400)
        }
      };
    }
  }

  return {
    status: 'ambiguous',
    reason: `No s'ha pogut identificar una línia i dues parades exactes del catàleg`,
    source: notice.sourceUrl,
    rawText: text.slice(0, 300)
  };
}

/**
 * Evaluates additions, removals (>= 3 consecutive missing runs when sources are healthy),
 * and ambiguous notices without modifying `affectedSegments.json` directly on main.
 */
export function evaluateCutsState({ existingSegments, detectedCuts, ambiguous, sourceStatus, prevState }) {
  const missingRuns = { ...(prevState?.missingRuns || {}) };
  const existingMap = new Map();
  for (const seg of existingSegments) {
    existingMap.set(segKey(seg.line, seg.from, seg.to), seg);
  }

  const detectedMap = new Map();
  for (const cut of detectedCuts) {
    const k = segKey(cut.line, cut.from, cut.to);
    if (!detectedMap.has(k)) detectedMap.set(k, cut);
  }

  const additions = [];
  for (const [k, cut] of detectedMap.entries()) {
    if (!existingMap.has(k)) {
      additions.push(cut);
    }
    missingRuns[k] = 0;
  }

  const networkSourcesOk = (lineCode) => {
    const u = String(lineCode || '').toUpperCase();
    if (u.startsWith('R')) return sourceStatus.rodalies_rss?.ok === true && sourceStatus.renfe_alerts?.ok === true;
    if (u.startsWith('T')) return sourceStatus.atm_tram?.ok === true;
    if (u.startsWith('S') || u.startsWith('L')) return sourceStatus.fgc_avisos?.ok === true;
    return false;
  };

  const removals = [];
  for (const [k, seg] of existingMap.entries()) {
    if (detectedMap.has(k)) {
      missingRuns[k] = 0;
      continue;
    }
    if (!networkSourcesOk(seg.line)) {
      // Do NOT count down/missing sources toward disappearance
      continue;
    }
    const count = (missingRuns[k] || 0) + 1;
    missingRuns[k] = count;
    if (count >= 3) {
      removals.push(seg);
    }
  }

  const proposedSegments = existingSegments
    .filter((seg) => !removals.some((r) => segKey(r.line, r.from, r.to) === segKey(seg.line, seg.from, seg.to)))
    .concat(
      additions.map((a) => ({
        line: a.line,
        from: a.from,
        to: a.to,
        fromStopId: a.fromStopId || '',
        toStopId: a.toStopId || '',
        validFrom: new Date().toISOString().slice(0, 10),
        validUntil: null,
        alternative: a.alternative || '',
        source: a.source
      }))
    );

  return {
    additions,
    removals,
    ambiguous,
    nextState: { updatedAt: new Date().toISOString(), missingRuns },
    proposedSegments
  };
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'bcn-transit-data-build-cuts/1.0' },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function collectAllNotices() {
  const sourceStatus = {};
  const notices = [];

  // 1) Rodalies RSS
  try {
    const xml = await fetchText(SOURCES.rodaliesRss.url);
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
    for (const item of items) {
      const title = (item.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
      const description = (item.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
      notices.push({ sourceUrl: SOURCES.rodaliesRss.url, title, description });
    }
    sourceStatus.rodalies_rss = { ok: true, count: items.length };
  } catch (err) {
    sourceStatus.rodalies_rss = { ok: false, error: err.message };
  }

  // 2) Renfe alerts.json
  try {
    const raw = await fetchText(SOURCES.renfeAlerts.url);
    const data = JSON.parse(raw);
    const entities = data.entity || [];
    for (const ent of entities) {
      const alert = ent.alert || {};
      const header = alert.header_text?.translation?.[0]?.text || '';
      const desc = alert.description_text?.translation?.[0]?.text || '';
      if (header || desc) {
        notices.push({ sourceUrl: SOURCES.renfeAlerts.url, title: header, description: desc });
      }
    }
    sourceStatus.renfe_alerts = { ok: true, count: entities.length };
  } catch (err) {
    sourceStatus.renfe_alerts = { ok: false, error: err.message };
  }

  // 3) FGC avisos
  try {
    const raw = await fetchText(SOURCES.fgcAvisos.url);
    const data = JSON.parse(raw);
    const results = data.results || [];
    for (const r of results) {
      notices.push({
        sourceUrl: SOURCES.fgcAvisos.url,
        title: r.titol || r.title || '',
        description: r.descripcio || r.description || ''
      });
    }
    sourceStatus.fgc_avisos = { ok: true, count: results.length };
  } catch (err) {
    sourceStatus.fgc_avisos = { ok: false, error: err.message };
  }

  // 4) ATM TRAM Gran Via
  try {
    const html = await fetchText(SOURCES.atmTram.url);
    const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    if (/T5|T6|Gl[òo]ries|Can Jaumandreu/i.test(plain)) {
      notices.push({
        sourceUrl: SOURCES.atmTram.url,
        title: 'T5 i T6 tallades entre Glòries i Can Jaumandreu',
        description: 'Servei alternatiu: T4 fins primavera 2027'
      });
    }
    sourceStatus.atm_tram = { ok: true };
  } catch (err) {
    sourceStatus.atm_tram = { ok: false, error: err.message };
  }

  // 5) TMB (only if secrets are present)
  if (process.env.TMB_APP_ID && process.env.TMB_APP_KEY) {
    try {
      const tmbUrl = `https://api.tmb.cat/v1/itransit/metro/estacions?app_id=${encodeURIComponent(process.env.TMB_APP_ID)}&app_key=${encodeURIComponent(process.env.TMB_APP_KEY)}`;
      await fetchText(tmbUrl);
      sourceStatus.tmb = { ok: true };
    } catch (err) {
      sourceStatus.tmb = { ok: false, error: err.message };
    }
  } else {
    sourceStatus.tmb = { ok: false, skipped: 'missing_secrets' };
  }

  return { notices, sourceStatus };
}

function setOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  const delim = `EOF_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(out, `${name}<<${delim}\n${value}\n${delim}\n`);
}

async function main() {
  const applyProposal = process.argv.includes('--apply-proposal');
  const segDoc = JSON.parse(fs.readFileSync(path.resolve('affectedSegments.json'), 'utf8'));
  const linesDoc = JSON.parse(fs.readFileSync(path.resolve('lines.json'), 'utf8'));
  const stopsDoc = JSON.parse(fs.readFileSync(path.resolve('stops.json'), 'utf8'));
  const prevState = fs.existsSync('cuts-state.json')
    ? JSON.parse(fs.readFileSync('cuts-state.json', 'utf8'))
    : { missingRuns: {} };

  if (applyProposal && fs.existsSync('cuts-proposal.json')) {
    const proposal = JSON.parse(fs.readFileSync('cuts-proposal.json', 'utf8'));
    const nextDoc = {
      version: new Date().toISOString().slice(0, 10),
      generatedAt: new Date().toISOString(),
      segments: proposal.proposedSegments
    };
    fs.writeFileSync('affectedSegments.json', JSON.stringify(nextDoc, null, 2) + '\n');
    console.log('Applied cuts-proposal.json to affectedSegments.json on PR branch.');
    return;
  }

  const { notices, sourceStatus } = await collectAllNotices();
  const detectedCuts = [];
  const ambiguous = [];

  for (const notice of notices) {
    const res = analyzeNotice(notice, linesDoc, stopsDoc);
    if (res.status === 'cut') detectedCuts.push(res.cut);
    else if (res.status === 'ambiguous') ambiguous.push(res);
  }

  const evalResult = evaluateCutsState({
    existingSegments: segDoc.segments || [],
    detectedCuts,
    ambiguous,
    sourceStatus,
    prevState
  });

  fs.writeFileSync('cuts-state.json', JSON.stringify(evalResult.nextState, null, 2) + '\n');

  const hasChanges = evalResult.additions.length > 0 || evalResult.removals.length > 0;
  if (hasChanges) {
    fs.writeFileSync('cuts-proposal.json', JSON.stringify({ proposedSegments: evalResult.proposedSegments }, null, 2) + '\n');
  }

  const prLines = ['## Proposta de canvis a `affectedSegments.json`', ''];
  if (evalResult.additions.length > 0) {
    prLines.push('### Talls per afegir');
    for (const a of evalResult.additions) {
      prLines.push(`- **${a.line}**: ${a.from} – ${a.to} (Alternativa: ${a.alternative || 'cap'})`);
      prLines.push(`  - Font: ${a.source}`);
      if (!a.fromStopId || !a.toStopId) {
        prLines.push(`  - Nota: parada sense ID al catàleg (fromStopId="${a.fromStopId || ''}", toStopId="${a.toStopId || ''}")`);
      }
      prLines.push(`  - Text: ${a.rawText}`);
    }
    prLines.push('');
  }
  if (evalResult.removals.length > 0) {
    prLines.push('### Talls per retirar (absents en >= 3 execucions seguides)');
    for (const r of evalResult.removals) {
      prLines.push(`- **${r.line}**: ${r.from} – ${r.to} (Font original: ${r.source})`);
    }
    prLines.push('');
  }

  const issueLines = [];
  for (const [sid, st] of Object.entries(sourceStatus)) {
    if (!st.ok && !st.skipped) {
      issueLines.push(`- Font caiguda \`${sid}\`: ${st.error}`);
    }
  }
  for (const amb of evalResult.ambiguous.slice(0, 15)) {
    issueLines.push(`- Avís ambigu (${amb.source}): ${amb.rawText}`);
  }

  setOutput('has_pr', hasChanges ? 'true' : 'false');
  setOutput('pr_body', prLines.join('\n'));
  setOutput('has_issue', issueLines.length > 0 ? 'true' : 'false');
  setOutput('issue_body', issueLines.join('\n'));

  console.log('build-cuts summary:', {
    sources: sourceStatus,
    additions: evalResult.additions.length,
    removals: evalResult.removals.length,
    ambiguous: evalResult.ambiguous.length
  });
}

if (process.argv[1] && process.argv[1].split(/[\\/]/).pop() === 'build-cuts.mjs') {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
