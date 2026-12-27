import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { extractZipFiles, parseCsv, regenerateFromFeeds, sha256, normalizeStopName, haversineMeters } from './update-gtfs.mjs';

function buildTestZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compBuf);
    centralParts.push(central);
    offset += local.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const existingStops = JSON.parse(fs.readFileSync('stops.json', 'utf8'));
const existingLines = JSON.parse(fs.readFileSync('lines.json', 'utf8'));

const modifiedZip = buildTestZip({
  'stops.txt': 'stop_id,stop_code,stop_name,stop_lat,stop_lon\nTBX999,TBX999,"Parada Nova Test",41.399999,2.199999\n',
  'routes.txt': 'route_id,route_short_name,route_long_name,route_color\nT4,T4,"Verdaguer - Sant Adrià",11AA44\n'
});

const extracted = extractZipFiles(modifiedZip, ['stops.txt', 'routes.txt']);
const parsedStops = parseCsv(extracted['stops.txt']);
const parsedRoutes = parseCsv(extracted['routes.txt']);

const { stopsDoc, linesDoc } = regenerateFromFeeds(
  [{ id: 'tram_tbx', network: 'tram', operator: 'TRAM', stops: parsedStops, routes: parsedRoutes }],
  existingStops,
  existingLines,
  '2027-01-02T04:00:00Z'
);

const origStopsHash = sha256(Buffer.from(JSON.stringify(existingStops)));
const newStopsHash = sha256(Buffer.from(JSON.stringify(stopsDoc)));
const origLinesHash = sha256(Buffer.from(JSON.stringify(existingLines)));
const newLinesHash = sha256(Buffer.from(JSON.stringify(linesDoc)));

assert.notEqual(newStopsHash, origStopsHash, 'stops.json sha256 must change when GTFS stops.txt changes');
assert.notEqual(newLinesHash, origLinesHash, 'lines.json sha256 must change when GTFS routes.txt changes');
assert.ok(stopsDoc.stops.some(s => s.name === 'Parada Nova Test'), 'New stop from stops.txt must appear in stops.json');
assert.equal(linesDoc.lines.find(l => l.code === 'T4').color, '#11AA44', 'Route color from routes.txt must update lines.json');

// Verify no two TRAM stops share the same normalized name within 50m (even when GTFS feed uses a different stop_code)
const sampleTram = existingStops.stops.find(s => s.network === 'tram');
assert.ok(sampleTram, 'Baseline must have a tram stop');
const dupCheck = regenerateFromFeeds(
  [{
    id: 'tram_tbx',
    network: 'tram',
    operator: 'TRAM',
    stops: [{ stop_id: 'ALT999', stop_code: 'ALT999', stop_name: sampleTram.name, stop_lat: String(sampleTram.lat), stop_lon: String(sampleTram.lon) }],
    routes: []
  }],
  existingStops,
  existingLines,
  '2027-01-02T04:00:00Z'
);
const usedInLines = new Set();
for (const l of (existingLines.lines || [])) {
  for (const sid of (l.stops || [])) usedInLines.add(sid);
}
for (const g of (existingLines.interchangeGroups || [])) {
  for (const sid of (g.stops || [])) usedInLines.add(sid);
}

const tramStops = dupCheck.stopsDoc.stops.filter(s => s.network === 'tram');
assert.equal(tramStops.some(s => s.id === 'tram:ALT999'), false, 'Duplicate GTFS TRAM stop within 50m must be discarded');
for (let i = 0; i < tramStops.length; i++) {
  assert.ok(tramStops[i].id.startsWith('tram:'), `TRAM stop id must use tram: prefix, got ${tramStops[i].id}`);
  for (let j = i + 1; j < tramStops.length; j++) {
    if (normalizeStopName(tramStops[i].name) === normalizeStopName(tramStops[j].name)) {
      const dist = haversineMeters(tramStops[i].lat, tramStops[i].lon, tramStops[j].lat, tramStops[j].lon);
      if (usedInLines.has(tramStops[i].id) && usedInLines.has(tramStops[j].id)) continue;
      assert.ok(dist >= 50, `Duplicate TRAM stop "${tramStops[i].name}" (${tramStops[i].id} vs ${tramStops[j].id}) within ${dist.toFixed(1)}m (< 50m)`);
    }
  }
}
const newStop = stopsDoc.stops.find(s => s.name === 'Parada Nova Test');
assert.ok(newStop && newStop.id.startsWith('tram:'), 'New TRAM stop must use stable tram: id');
console.log('PASS: test-update-gtfs.mjs verified stops.json, lines.json, sha256 and TRAM <50m deduplication!');
