import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { extractZipFiles, parseCsv, regenerateFromFeeds, sha256, normalizeStopName, haversineMeters, buildTramSchedulesFromZips, buildRodaliesGtfsFromZip } from './update-gtfs.mjs';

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

// Verify tramSchedules.json generation from GTFS (calendar_dates.txt)
const tramDoc = JSON.parse(fs.readFileSync('tramSchedules.json', 'utf8'));
assert.ok(Array.isArray(tramDoc.stops) && tramDoc.stops.length >= 20, 'tramSchedules.json must contain stops');
assert.ok(Array.isArray(tramDoc.trips) && tramDoc.trips.length >= 100, 'tramSchedules.json must contain trips');
assert.ok(tramDoc.calendarDates && Object.keys(tramDoc.calendarDates).length > 0, 'tramSchedules.json must contain calendarDates');
assert.ok(tramDoc.trips.some(t => t[0] === 'T5'), 'tramSchedules.json must contain T5 trips');

// Verify Rodalies calendar_dates.txt parsing (added/removed exceptions for holidays)
const fakeRodaliesStops = Array.from({ length: 105 }, (_, i) => `788${String(i).padStart(2, '0')},Stop ${i},41.38,2.17`).join('\n');
const fakeTrips = Array.from({ length: 505 }, (_, i) => `51T0001,SVC_${i % 2},T${i},Blanes`).join('\n');
const fakeStopTimes = Array.from({ length: 505 }, (_, i) => `T${i},08:00:00,08:00:00,788${String(i % 105).padStart(2, '0')},1\nT${i},08:15:00,08:15:00,788${String((i + 1) % 105).padStart(2, '0')},2`).join('\n');
const fakeRodaliesZip = buildTestZip({
  'routes.txt': 'route_id,route_short_name\n51T0001,R1\n',
  'stops.txt': `stop_id,stop_name,stop_lat,stop_lon\n${fakeRodaliesStops}\n`,
  'trips.txt': `route_id,service_id,trip_id,trip_headsign\n${fakeTrips}\n`,
  'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${fakeStopTimes}\n`,
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nSVC_0,1,1,1,1,1,0,0,20261201,20270131\nSVC_1,0,0,0,0,0,0,1,20261201,20270131\n',
  'calendar_dates.txt': 'service_id,date,exception_type\nSVC_0,20261225,2\nSVC_1,20261225,1\n'
});
const rodTest = buildRodaliesGtfsFromZip(fakeRodaliesZip);
assert.deepEqual(rodTest.calendarDates.SVC_0.removed, ['20261225'], 'Rodalies must preserve removed holiday exception');
assert.deepEqual(rodTest.calendarDates.SVC_1.added, ['20261225'], 'Rodalies must preserve added holiday exception');

// Verify new routes are added and missing routes are marked inactive with routeChanges notice
const routeSyncRes = regenerateFromFeeds(
  [{
    id: 'fgc_test',
    network: 'fgc',
    operator: 'FGC',
    stops: [{ stop_id: 'S1', stop_code: 'S1', stop_name: 'Stop 1', stop_lat: '41.38', stop_lon: '2.17' }],
    routes: [{ route_id: 'NEW1', route_short_name: 'L99', route_long_name: 'Nova Línia', route_color: '123456' }],
    trips: [{ trip_id: 'T_NEW', route_id: 'NEW1' }],
    stopTimes: [{ trip_id: 'T_NEW', stop_id: 'S1', stop_sequence: '1' }]
  }],
  { stops: [] },
  { lines: [{ id: 'fgc-old1', network: 'fgc', code: 'OLD1', name: 'Antiga', color: '#000000', stops: [] }] },
  '2026-12-29T10:00:00Z'
);
assert.ok(routeSyncRes.linesDoc.lines.some(l => l.code === 'L99' && l.operator === 'FGC' && l.stops.includes('fgc_test:S1')), 'New feed route must be added with network, operator, and stops');
assert.ok(routeSyncRes.linesDoc.lines.some(l => l.code === 'OLD1' && l.inactive === true), 'Missing route must be marked inactive instead of deleted');
assert.ok(routeSyncRes.routeChanges.added.includes('fgc:L99'), 'routeChanges.added must report fgc:L99');
assert.ok(routeSyncRes.routeChanges.disappeared.includes('fgc:OLD1'), 'routeChanges.disappeared must report fgc:OLD1');

console.log('PASS: test-update-gtfs.mjs verified stops.json, lines.json, sha256, TRAM <50m deduplication, tramSchedules, and Rodalies calendarDates!');
