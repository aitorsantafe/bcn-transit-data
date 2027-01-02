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


// 1.4.bis: avisar códigos duplicados en más de una ruta del feed GTFS si está disponible
try {
  const zipPath = process.env.INTERURBAN_GTFS_ZIP || 'busos-interurbans-GTFS.zip';
  if (fs.existsSync(zipPath)) {
    const files = extractZipFiles(fs.readFileSync(zipPath), ['routes.txt']);
    const routes = parseCsv(files['routes.txt'] || '');
    const counts = new Map();
    for (const r of routes) {
      const m = /^\(([^)]+)\)/.exec(r.route_long_name || '');
      const code = (m ? m[1] : (r.route_short_name || '')).trim();
      if (!code) continue;
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    const dups = [...counts.entries()].filter(([, n]) => n > 1).map(([c, n]) => `${c}(${n})`);
    if (dups.length > 0) console.warn(`WARN: codis interurbans en més d'una ruta GTFS: ${dups.join(', ')}`);
    else console.log('INFO: cap codi interurbà duplicat al feed GTFS.');
  } else {
    const lines = JSON.parse(fs.readFileSync('lines.json', 'utf8')).lines || [];
    const counts = new Map();
    for (const l of lines) {
      if (l.network !== 'interurban') continue;
      const k = String(l.code || '').toUpperCase();
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const dups = [...counts.entries()].filter(([, n]) => n > 1).map(([c, n]) => `${c}(${n})`);
    if (dups.length > 0) console.warn(`WARN: codis interurbans duplicats al catàleg: ${dups.join(', ')}`);
    else console.log('INFO: sense zip GTFS local; cap codi interurbà duplicat al catàleg.');
  }
} catch (err) {
  console.warn(`WARN: no s'ha pogut comprovar codis duplicats: ${err.message}`);
}

function hm(mins) { const h = String(Math.floor(mins / 60)).padStart(2,'0'); const m = String(mins%60).padStart(2,'0'); return `${h}:${m}:00`; }
function makeStopTimes(tripId, baseMins, nStops, step=10) {
  // two stops (0 outbound end A->B)
  const rows = [];
  for (let i=0;i<nStops;i++) {
    const t = hm(baseMins + i*step);
    rows.push(`${tripId},${t},${t},S${i+1},${i+1}`);
  }
  return rows;
}

// --- Synthetic GTFS zip for date logic (2027-01-11 / 2027-01-06 / 2026-08-10) ---
function buildSyntheticInterurbanZip() {
  // Two routes: 400 and 502. Stops S1,S2 near BCN.
  const routes = 'route_id,route_short_name,route_long_name,route_color\nR400,400,(400) Barcelona - Test,FF0000\nR502,502,(502) Barcelona - Test2,00FF00\n';
  const stops = 'stop_id,stop_name,stop_lat,stop_lon\nS1,Barcelona Centre,41.3874,2.1686\nS2,Test Dest,41.5000,2.2000\n';
  // Services:
  // FEINER_400: normal weekday service (Mon-Fri) via calendar - but we use calendar_dates-only pattern? No, easier use calendar.
  // FESTIU_400: runs on Sundays (calendar Sunday=1) and also added on holiday weekdays by exception; also we can make it calendar Sun.
  // DISSABTE_400: Saturday
  // FEINER_502: Mon-Fri
  // AUG_FEINER_400: august weekday (different schedule) - use calendar_dates additions on 2026-08-10? Better use a service active by calendar in aug range and also by exception.
  // We'll use calendar+calendar_dates mix to be realistic.
  const calendar = [
    'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date',
    'FEINER_400,1,1,1,1,1,0,0,20260601,20260731',
    'FEINER_400B,1,1,1,1,1,0,0,20260901,20270601',
    'DISSABTE_400,0,0,0,0,0,1,0,20260601,20270601',
    'FESTIU_400,0,0,0,0,0,0,1,20260601,20270601',
    'FEINER_502,1,1,1,1,1,0,0,20260601,20260731',
    'FEINER_502B,1,1,1,1,1,0,0,20260901,20270601',
    'AUG_400,1,1,1,1,1,0,0,20260801,20260831',
    'AUG_502,1,1,1,1,1,0,0,20260801,20260831',
  ].join('\n') + '\n';
  // calendar_dates: make 2027-01-06 (Wed, holiday) use FESTIU_400 (add FESTIU_400, remove FEINER_400B). Also 2027-01-06 is in range.
  const calendarDates = [
    'service_id,date,exception_type',
    'FEINER_400B,20270106,2',
    'FESTIU_400,20270106,1',
    'FEINER_502B,20270106,2',
  ].join('\n') + '\n';

  // Trips
  const trips = ['route_id,service_id,trip_id,direction_id,trip_headsign'];
  const stopTimes = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence'];
  let tid = 0;
  function addTrip(route, service, dir, depMin, headsign) {
    const id = `T${++tid}`;
    trips.push(`${route},${service},${id},${dir},${headsign}`);
    // 2 stops
    const t1 = hm(depMin);
    const t2 = hm(depMin + 30);
    if (dir === 0) {
      stopTimes.push(`${id},${t1},${t1},S1,1`);
      stopTimes.push(`${id},${t2},${t2},S2,2`);
    } else {
      stopTimes.push(`${id},${t1},${t1},S2,1`);
      stopTimes.push(`${id},${t2},${t2},S1,2`);
    }
  }

  // 400 feiner dir0: 29 trips 05:45 (345) to 21:50 (1310)
  const feiner400Dir0 = [345, 375, 405, 435, 465, 495, 525, 555, 585, 615, 645, 675, 705, 735, 765, 795, 825, 855, 885, 915, 945, 975, 1005, 1035, 1065, 1095, 1125, 1210, 1310]; // 29
  // 400 feiner dir1: 29 trips 06:45 (405) to 22:20 (1340)
  const feiner400Dir1 = feiner400Dir0.map(m => m + 60); // 405..1370 but last should be 1340
  feiner400Dir1[feiner400Dir1.length - 1] = 1340; // 22:20
  assert.equal(feiner400Dir0.length, 29);
  assert.equal(feiner400Dir1.length, 29);
  assert.equal(feiner400Dir0[0], 345); assert.equal(feiner400Dir0[28], 1310);
  assert.equal(feiner400Dir1[0], 405); assert.equal(feiner400Dir1[28], 1340);
  for (const m of feiner400Dir0) { addTrip('R400','FEINER_400',0,m,'Test Dest'); addTrip('R400','FEINER_400B',0,m,'Test Dest'); }
  for (const m of feiner400Dir1) { addTrip('R400','FEINER_400',1,m,'Barcelona Centre'); addTrip('R400','FEINER_400B',1,m,'Barcelona Centre'); }

  // 400 dissabte: 14/14
  const diss400Dir0 = [420,480,540,600,660,720,780,840,900,960,1020,1080,1140,1260]; // 14 07:00..21:00
  const diss400Dir1 = diss400Dir0.map(m=>m+30);
  assert.equal(diss400Dir0.length,14);
  for (const m of diss400Dir0) addTrip('R400','DISSABTE_400',0,m,'Test Dest');
  for (const m of diss400Dir1) addTrip('R400','DISSABTE_400',1,m,'Barcelona Centre');

  // 400 festiu: 12/12
  const fest400Dir0 = [480,540,600,660,720,780,840,900,960,1020,1140,1260]; // 12 08:00..21:00
  const fest400Dir1 = fest400Dir0.map(m=>m+30);
  assert.equal(fest400Dir0.length,12);
  for (const m of fest400Dir0) addTrip('R400','FESTIU_400',0,m,'Test Dest');
  for (const m of fest400Dir1) addTrip('R400','FESTIU_400',1,m,'Barcelona Centre');

  // 502 feiner: 4/4
  const f502d0 = [420, 600, 780, 1020];
  const f502d1 = [480, 660, 840, 1080];
  for (const m of f502d0) { addTrip('R502','FEINER_502',0,m,'Test Dest'); addTrip('R502','FEINER_502B',0,m,'Test Dest'); }
  for (const m of f502d1) { addTrip('R502','FEINER_502',1,m,'Barcelona Centre'); addTrip('R502','FEINER_502B',1,m,'Barcelona Centre'); }

  // August 400: 12 per dir starting 06:20/06:50 (different from normal)
  const aug400d0 = [380,440,500,560,620,680,740,800,860,920,980,1040]; // 12 starting 06:20
  const aug400d1 = [410,470,530,590,650,710,770,830,890,950,1010,1070]; // 12 starting 06:50
  assert.equal(aug400d0[0], 380); // 06:20
  assert.equal(aug400d1[0], 410); // 06:50
  for (const m of aug400d0) addTrip('R400','AUG_400',0,m,'Test Dest');
  for (const m of aug400d1) addTrip('R400','AUG_400',1,m,'Barcelona Centre');

  // August 502: 3 per dir
  const aug502d0 = [420, 720, 1020];
  const aug502d1 = [480, 780, 1080];
  for (const m of aug502d0) addTrip('R502','AUG_502',0,m,'Test Dest');
  for (const m of aug502d1) addTrip('R502','AUG_502',1,m,'Barcelona Centre');

  return buildTestZip({
    'routes.txt': routes,
    'stops.txt': stops,
    'trips.txt': trips.join('\n') + '\n',
    'stop_times.txt': stopTimes.join('\n') + '\n',
    'calendar.txt': calendar,
    'calendar_dates.txt': calendarDates,
  });
}

const { buildInterurbanFromZip } = await import('./update-gtfs.mjs');
const synthZip = buildSyntheticInterurbanZip();

// referenceDate 2027-01-11 (Mon laborable) - summary should be 400 29/14/12 and 502 4/0/0
const synthDoc = buildInterurbanFromZip(synthZip, 30, { referenceDate: '2027-01-11' });
const by = new Map();
for (const e of synthDoc.summary) by.set(`${e.code}|${e.dir}|${e.day}`, e);
const g = (c,d,day) => by.get(`${c}|${d}|${day}`);
assert.equal(g('400',0,'feiner')?.trips, 29, 'synth 400 feiner dir0');
assert.equal(g('400',1,'feiner')?.trips, 29, 'synth 400 feiner dir1');
assert.equal(g('400',0,'feiner')?.first, 345);
assert.equal(g('400',0,'feiner')?.last, 1310);
assert.equal(g('400',1,'feiner')?.first, 405);
assert.equal(g('400',1,'feiner')?.last, 1340);
assert.equal(g('400',0,'dissabte')?.trips, 14);
assert.equal(g('400',1,'dissabte')?.trips, 14);
assert.equal(g('400',0,'festiu')?.trips, 12);
assert.equal(g('400',1,'festiu')?.trips, 12);
assert.equal(g('502',0,'feiner')?.trips, 4);
assert.equal(g('502',1,'feiner')?.trips, 4);
assert.equal(g('502',0,'dissabte'), undefined);
assert.equal(g('502',1,'dissabte'), undefined);
assert.equal(g('502',0,'festiu'), undefined);
assert.equal(g('502',1,'festiu'), undefined);
console.log('PASS: synthetic summary 400=29/14/12 502=4/0/0 (ref 2027-01-11)');

// Schedule by date: 60 days, 2027-01-06 exists and is festiu (12 trips)
const sched400Synth = synthDoc.schedules['400'];
const datesKeys = Object.keys(sched400Synth.dates);
assert.equal(datesKeys.length, 60, 'synth 400 must have 60 dates');
assert.equal(datesKeys[0], '2027-01-11');
assert.equal(datesKeys[59], '2027-03-11');
assert.ok('2027-01-06' in sched400Synth.dates === false, '2027-01-06 not in window starting 2027-01-11'); // window starts 2027-01-11
// but with ref 2027-01-02 it must be present
const synthDoc2 = buildInterurbanFromZip(synthZip, 30, { referenceDate: '2027-01-02' });
const sched400Synth2 = synthDoc2.schedules['400'];
assert.equal(Object.keys(sched400Synth2.dates).length, 60);
assert.ok(Object.prototype.hasOwnProperty.call(sched400Synth2.dates, '2027-01-06'));
const d06 = sched400Synth2.dates['2027-01-06'];
assert.ok(d06 !== null, '2027-01-06 must not be null');
const s06 = sched400Synth2.schedules[d06];
const d06dir0 = s06.dirs.find(d=>d.dir===0);
const d06dir1 = s06.dirs.find(d=>d.dir===1);
assert.equal(d06dir0.trips.length, 12, '2027-01-06 dir0 must be festiu (12 trips)');
assert.equal(d06dir1.trips.length, 12, '2027-01-06 dir1 must be festiu (12 trips)');
console.log('PASS: synthetic schedule 2027-01-06 festiu 12/12');

// A normal feiner day (2027-01-11) in ref 2027-01-02 window should point to feiner schedule (29 trips)
const d11 = sched400Synth2.dates['2027-01-11'];
const s11 = sched400Synth2.schedules[d11];
assert.equal(s11.dirs.find(d=>d.dir===0).trips.length, 29);
assert.equal(s11.dirs.find(d=>d.dir===1).trips.length, 29);
console.log('PASS: synthetic schedule 2027-01-11 feiner 29/29');

// August 2026-08-10: ref 2026-08-10, 400 should have 12 trips starting 06:20/06:50; 502 3 trips
const synthAug = buildInterurbanFromZip(synthZip, 30, { referenceDate: '2026-08-10' });
const sched400Aug = synthAug.schedules['400'];
assert.ok(Object.prototype.hasOwnProperty.call(sched400Aug.dates, '2026-08-10'));
const dAug = sched400Aug.dates['2026-08-10'];
assert.ok(dAug !== null);
const sAug = sched400Aug.schedules[dAug];
const augDir0 = sAug.dirs.find(d=>d.dir===0);
const augDir1 = sAug.dirs.find(d=>d.dir===1);
assert.equal(augDir0.trips.length, 12, 'aug 400 dir0 12');
assert.equal(augDir1.trips.length, 12, 'aug 400 dir1 12');
assert.equal(augDir0.trips[0][0], '06:20', 'aug 400 dir0 first 06:20');
assert.equal(augDir1.trips[0][0], '06:50', 'aug 400 dir1 first 06:50');
const sched502Aug = synthAug.schedules['502'];
const dAug502 = sched502Aug.dates['2026-08-10'];
assert.ok(dAug502 !== null);
const sAug502 = sched502Aug.schedules[dAug502];
assert.equal(sAug502.dirs.find(d=>d.dir===0).trips.length, 3, 'aug 502 dir0 3');
assert.equal(sAug502.dirs.find(d=>d.dir===1).trips.length, 3, 'aug 502 dir1 3');
console.log('PASS: synthetic august 2026-08-10 (400 12/12 06:20/06:50, 502 3/3)');

// 2027-01-06 classified as festiu in summary window when window includes it
const synthDoc3 = buildInterurbanFromZip(synthZip, 30, { referenceDate: '2027-01-01' }); // window includes 2027-01-06
const by3 = new Map();
for (const e of synthDoc3.summary) by3.set(`${e.code}|${e.dir}|${e.day}`, e);
assert.equal(by3.get('400|0|festiu')?.trips, 12, 'festiu mode must be 12 when 2027-01-06 in window');
assert.equal(by3.get('400|0|feiner')?.trips, 29, 'feiner mode must stay 29 even with 2027-01-06 in window');
console.log('PASS: 2027-01-06 counted as festiu, not feiner');

// --- Real GTFS zip checks (if available) ---
const realZipPath = ['/tmp/gencat_gtfs.zip', process.env.INTERURBAN_GTFS_ZIP, 'busos-interurbans-GTFS.zip'].find(p => p && fs.existsSync(p));
if (realZipPath) {
  const realBuf = fs.readFileSync(realZipPath);
  const realDoc = buildInterurbanFromZip(realBuf, 30, { referenceDate: '2027-01-11' });
  const br = new Map();
  for (const e of realDoc.summary) br.set(`${e.code}|${e.dir}|${e.day}`, e);
  const rg = (c,d,day) => br.get(`${c}|${d}|${day}`);
  assert.equal(rg('400',0,'feiner')?.trips, 29, 'real 400 feiner dir0 29');
  assert.equal(rg('400',1,'feiner')?.trips, 29, 'real 400 feiner dir1 29');
  assert.equal(rg('400',0,'feiner')?.first, 345);
  assert.equal(rg('400',0,'feiner')?.last, 1310);
  assert.equal(rg('400',1,'feiner')?.first, 405);
  assert.equal(rg('400',1,'feiner')?.last, 1340);
  assert.equal(rg('400',0,'dissabte')?.trips, 14);
  assert.equal(rg('400',1,'dissabte')?.trips, 14);
  assert.equal(rg('400',0,'festiu')?.trips, 12);
  assert.equal(rg('400',1,'festiu')?.trips, 12);
  assert.equal(rg('502',0,'feiner')?.trips, 4);
  assert.equal(rg('502',1,'feiner')?.trips, 4);
  assert.equal(rg('502',0,'dissabte'), undefined);
  assert.equal(rg('502',1,'dissabte'), undefined);
  assert.equal(rg('502',0,'festiu'), undefined);
  assert.equal(rg('502',1,'festiu'), undefined);
  console.log('PASS: real GTFS ref 2027-01-11 gives 400=29/14/12 and 502=4/0/0');

  const realJan2 = buildInterurbanFromZip(realBuf, 30, { referenceDate: '2027-01-02' });
  const s400r2 = realJan2.schedules['400'];
  const k06 = s400r2.dates['2027-01-06'];
  assert.ok(k06 !== null, 'real 2027-01-06 must exist');
  const sch06 = s400r2.schedules[k06];
  assert.equal(sch06.dirs.find(d=>d.dir===0).trips.length, 12, 'real 2027-01-06 dir0 12');
  assert.equal(sch06.dirs.find(d=>d.dir===1).trips.length, 12, 'real 2027-01-06 dir1 12');
  console.log('PASS: real GTFS ref 2027-01-02 2027-01-06 is festiu (12/12)');

  const realAug = buildInterurbanFromZip(realBuf, 30, { referenceDate: '2026-08-10' });
  const s400aug = realAug.schedules['400'];
  const kAug = s400aug.dates['2026-08-10'];
  assert.ok(kAug !== null);
  const schAug = s400aug.schedules[kAug];
  const a0 = schAug.dirs.find(d=>d.dir===0);
  const a1 = schAug.dirs.find(d=>d.dir===1);
  assert.equal(a0.trips.length, 12, 'real aug 400 dir0 12');
  assert.equal(a1.trips.length, 12, 'real aug 400 dir1 12');
  assert.equal(a0.trips[0][0], '06:20', 'real aug 400 dir0 first 06:20');
  assert.equal(a1.trips[0][0], '06:50', 'real aug 400 dir1 first 06:50');
  const s502aug = realAug.schedules['502'];
  const kAug502 = s502aug.dates['2026-08-10'];
  const schAug502 = s502aug.schedules[kAug502];
  assert.equal(schAug502.dirs.find(d=>d.dir===0).trips.length, 3, 'real aug 502 dir0 3');
  assert.equal(schAug502.dirs.find(d=>d.dir===1).trips.length, 3, 'real aug 502 dir1 3');
  console.log('PASS: real GTFS ref 2026-08-10 august schedule (400 12/12 06:20/06:50, 502 3/3)');
} else {
  console.log('INFO: no real interurban GTFS zip found; skipping real-zip checks');
}

// --- Disk checks (after node update-gtfs.mjs) ---
const summaryDoc = JSON.parse(fs.readFileSync('interurbanSummary.json', 'utf8'));
const summary = summaryDoc.summary || [];
const byDisk = new Map();
for (const e of summary) byDisk.set(`${e.code}|${e.dir}|${e.day}`, e);
const gd = (code, dir, day) => byDisk.get(`${code}|${dir}|${day}`);

const schedIndex = JSON.parse(fs.readFileSync('schedules/index.json', 'utf8'));
const schedCount = Object.keys(schedIndex.files || {}).length;
assert.equal(schedCount, 286, `schedules/index.json must have 286 entries, got ${schedCount}`);

const sched400 = JSON.parse(fs.readFileSync('schedules/400.json', 'utf8'));
assert.ok(sched400.dates && typeof sched400.dates === 'object', 'schedules/400.json must have dates map');
const dateKeys = Object.keys(sched400.dates);
assert.equal(dateKeys.length, 60, `schedules/400.json must have 60 dates, got ${dateKeys.length}`);
if (Object.prototype.hasOwnProperty.call(sched400.dates, '2027-01-06')) {
  const k400_06 = sched400.dates['2027-01-06'];
  assert.ok(k400_06 !== null, '2027-01-06 must not be null in schedules/400.json');
  const sch400_06 = sched400.schedules[k400_06];
  assert.ok(sch400_06 && Array.isArray(sch400_06.dirs), '2027-01-06 schedule must have dirs');
  const d0_06 = sch400_06.dirs.find(d=>d.dir===0);
  const d1_06 = sch400_06.dirs.find(d=>d.dir===1);
  assert.equal(d0_06.trips.length, 12, `2027-01-06 dir0 must have 12 trips (festiu), got ${d0_06?.trips?.length}`);
  assert.equal(d1_06.trips.length, 12, `2027-01-06 dir1 must have 12 trips (festiu), got ${d1_06?.trips?.length}`);
  console.log('PASS: disk schedules/400.json has 60 dates and 2027-01-06 is festiu 12/12');
} else {
  console.log('INFO: schedules/400.json no longer includes 2027-01-06 (rolling window moved past it); skipping that specific date check');
}

// Summary disk check: expect 400=29/14/12 and 502=4/0/0 when reference is 2027-01-11 or not August
const refEnv = process.env.REFERENCE_DATE || '';
const isAugustRef = /^\d{4}-08-/.test(refEnv);
const diskVersion = summaryDoc.version || '';
const isAugustVersion = /^\d{4}-08-/.test(diskVersion);
const shouldCheckSummary = (refEnv === '2027-01-11') || (!isAugustRef && !isAugustVersion);
if (shouldCheckSummary) {
  const s400f0 = gd('400', 0, 'feiner');
  const s400f1 = gd('400', 1, 'feiner');
  const s400s0 = gd('400', 0, 'dissabte');
  const s400s1 = gd('400', 1, 'dissabte');
  const s400d0 = gd('400', 0, 'festiu');
  const s400d1 = gd('400', 1, 'festiu');
  assert.ok(s400f0 && s400f1 && s400s0 && s400s1 && s400d0 && s400d1, '400 must have feiner/dissabte/festiu for both dirs');
  assert.equal(s400f0.trips, 29, `400 feiner dir0 trips expected 29 got ${s400f0.trips}`);
  assert.equal(s400f1.trips, 29, `400 feiner dir1 trips expected 29 got ${s400f1.trips}`);
  assert.equal(s400f0.first, 345, `400 feiner dir0 first expected 345 (05:45) got ${s400f0.first}`);
  assert.equal(s400f0.last, 1310, `400 feiner dir0 last expected 1310 (21:50) got ${s400f0.last}`);
  assert.equal(s400f1.first, 405, `400 feiner dir1 first expected 405 (06:45) got ${s400f1.first}`);
  assert.equal(s400f1.last, 1340, `400 feiner dir1 last expected 1340 (22:20) got ${s400f1.last}`);
  assert.equal(s400s0.trips, 14);
  assert.equal(s400s1.trips, 14);
  assert.equal(s400d0.trips, 12);
  assert.equal(s400d1.trips, 12);
  const s502f0 = gd('502', 0, 'feiner');
  const s502f1 = gd('502', 1, 'feiner');
  assert.ok(s502f0 && s502f1, '502 must have feiner for both dirs');
  assert.equal(s502f0.trips, 4);
  assert.equal(s502f1.trips, 4);
  assert.equal(gd('502', 0, 'dissabte'), undefined);
  assert.equal(gd('502', 1, 'dissabte'), undefined);
  assert.equal(gd('502', 0, 'festiu'), undefined);
  assert.equal(gd('502', 1, 'festiu'), undefined);
  console.log('PASS: disk interurbanSummary 400=29/14/12 502=4/0/0');
} else {
  console.log(`INFO: skipping strict disk summary check (REFERENCE_DATE=${refEnv} version=${diskVersion})`);
}

console.log('PASS: test-update-gtfs.mjs verified!');
