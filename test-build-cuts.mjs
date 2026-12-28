import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyzeNotice, evaluateCutsState } from './build-cuts.mjs';

const linesDoc = JSON.parse(fs.readFileSync('lines.json', 'utf8'));
const stopsDoc = JSON.parse(fs.readFileSync('stops.json', 'utf8'));

// 1) Clear cut with line + two catalog stations + bus alternative
const clearRes = analyzeNotice({
  sourceUrl: 'https://www.gencat.cat/rodalies/incidencies_rodalies_rss_ca_ES.xml',
  title: 'Línia R3. Tallada la circulació entre Fabra i Puig i La Garriga',
  description: 'Sense servei ferroviari per obres. Servei alternatiu en bus.'
}, linesDoc, stopsDoc);
assert.equal(clearRes.status, 'cut');
assert.equal(clearRes.cut.line, 'R3');
assert.equal(clearRes.cut.alternative, 'Servei alternatiu en bus');

// 2) Ambiguous cut (no two catalog stations) goes to ambiguous (Issue)
const ambRes = analyzeNotice({
  sourceUrl: 'https://www.gencat.cat/rodalies/incidencies_rodalies_rss_ca_ES.xml',
  title: 'Afectació a Rodalies',
  description: 'Tallada la circulació per incidència tècnica en un tram de la xarxa.'
}, linesDoc, stopsDoc);
assert.equal(ambRes.status, 'ambiguous');

// 3) Removal only after 3 consecutive missing runs, and failed source does NOT count
const existing = [{ line: 'R3', from: 'Fabra i Puig', to: 'La Garriga', alternative: 'Bus', source: 'rss' }];
const failedSourceEval = evaluateCutsState({
  existingSegments: existing,
  detectedCuts: [],
  ambiguous: [],
  sourceStatus: { rodalies_rss: { ok: false }, renfe_alerts: { ok: true } },
  prevState: { missingRuns: { 'R3|fabra i puig|la garriga': 2 } }
});
assert.equal(failedSourceEval.removals.length, 0, 'Failed source must NOT trigger removal');

const healthyRun3 = evaluateCutsState({
  existingSegments: existing,
  detectedCuts: [],
  ambiguous: [],
  sourceStatus: { rodalies_rss: { ok: true }, renfe_alerts: { ok: true } },
  prevState: { missingRuns: { 'R3|fabra i puig|la garriga': 2 } }
});
assert.equal(healthyRun3.removals.length, 1, '3rd consecutive missing run with healthy sources must propose removal');

console.log('PASS: test-build-cuts.mjs verified clear cuts, ambiguous -> issue, and 3-run removal rule!');
