import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { extractZipFiles, parseCsv, regenerateFromFeeds, sha256 } from './update-gtfs.mjs';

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
console.log('PASS: test-update-gtfs.mjs verified stops.json, lines.json and sha256 regeneration!');
