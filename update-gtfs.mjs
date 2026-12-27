import fs from 'node:fs';
import crypto from 'node:crypto';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const GTFS_SOURCES = [
  { id: 'fgc', url: 'https://www.fgc.cat/google/google_transit.zip' },
  { id: 'tram_tbx', url: 'https://tram-web-service.tram.cat/api/opendata/gtfs?network=TBX' },
  { id: 'tram_tbs', url: 'https://tram-web-service.tram.cat/api/opendata/gtfs?network=TBS' },
  { id: 'amb', url: 'https://www.ambmobilitat.cat/OpenData/google_transit.zip' }
];

const sourceStatus = {};
for (const src of GTFS_SOURCES) {
  try {
    const res = await fetch(src.url, { headers: { 'User-Agent': 'bcn-transit-data/1.0' } });
    sourceStatus[src.id] = { ok: res.ok, status: res.status, bytes: res.ok ? (await res.arrayBuffer()).byteLength : 0 };
  } catch (err) {
    sourceStatus[src.id] = { ok: false, error: err.message };
  }
}

const segBuf = fs.readFileSync('affectedSegments.json');
const stopsBuf = fs.readFileSync('stops.json');
const today = new Date().toISOString().slice(0, 10);

const manifest = {
  version: today,
  generatedAt: new Date().toISOString(),
  sources: sourceStatus,
  files: {
    'affectedSegments.json': {
      url: 'https://aitorsantafe.github.io/bcn-transit-data/affectedSegments.json',
      sha256: sha256(segBuf)
    },
    'stops.json': {
      url: 'https://aitorsantafe.github.io/bcn-transit-data/stops.json',
      sha256: sha256(stopsBuf)
    }
  }
};

fs.writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
console.log('Updated manifest.json:', manifest.version, sourceStatus);
