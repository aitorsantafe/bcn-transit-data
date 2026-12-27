import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export const GTFS_SOURCES = [
  { id: 'fgc', network: 'fgc', operator: 'FGC', url: 'https://www.fgc.cat/google/google_transit.zip' },
  { id: 'tram_tbx', network: 'tram', operator: 'TRAM', url: 'https://opendata.tram.cat/GTFS/zip/TBX.zip' },
  { id: 'tram_tbs', network: 'tram', operator: 'TRAM', url: 'https://opendata.tram.cat/GTFS/zip/TBS.zip' },
  { id: 'amb', network: 'bus', operator: 'AMB', url: 'https://www.ambmobilitat.cat/OpenData/google_transit.zip' }
];

// Minimal pure-JS ZIP reader using Node built-in zlib (no external deps)
export function extractZipFiles(buffer, wantedNames) {
  const wanted = new Set(wantedNames.map(n => n.toLowerCase()));
  const out = {};
  // Locate End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65558); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP: EOCD not found');

  const cdOffset = buffer.readUInt32LE(eocd + 16);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  let pos = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    const fileName = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
    const baseName = fileName.split('/').pop().toLowerCase();

    if (wanted.has(baseName) && localHeaderOffset + 30 <= buffer.length) {
      const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const slice = buffer.subarray(dataStart, dataStart + compSize);
      if (method === 0) {
        out[baseName] = slice.toString('utf8');
      } else if (method === 8) {
        out[baseName] = zlib.inflateRawSync(slice).toString('utf8');
      }
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => {
    const obj = {};
    for (let i = 0; i < headers.length; i++) obj[headers[i]] = (r[i] ?? '').trim();
    return obj;
  });
}

export function normalizeStopName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[-–|']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function regenerateFromFeeds(parsedFeeds, existingStopsDoc, existingLinesDoc, nowIso = new Date().toISOString()) {
  const version = nowIso.slice(0, 10);
  const stopsMap = new Map();
  const stopsByCodeNet = new Map();

  for (const rawStop of (existingStopsDoc.stops || [])) {
    if (rawStop.network === 'tram' && !String(rawStop.id || '').startsWith('tram:')) {
      continue;
    }
    const s = { ...rawStop };
    stopsMap.set(s.id, s);
    stopsByCodeNet.set(`${s.network}:${String(s.code || '').toUpperCase()}`, s.id);
  }

  const findNearbyTramId = (name, lat, lon) => {
    const norm = normalizeStopName(name);
    if (!norm) return null;
    for (const s of stopsMap.values()) {
      if (s.network !== 'tram' || !String(s.id || '').startsWith('tram:')) continue;
      if (normalizeStopName(s.name) === norm && haversineMeters(s.lat, s.lon, lat, lon) < 50) {
        return s.id;
      }
    }
    return null;
  };

  const routesByNetCode = new Map();
  for (const feed of parsedFeeds) {
    for (const st of feed.stops) {
      const code = String(st.stop_code || st.stop_id || '').trim();
      const name = String(st.stop_name || '').trim();
      const lat = Number(st.stop_lat);
      const lon = Number(st.stop_lon);
      if (!code || !name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      let existingId = stopsByCodeNet.get(`${feed.network}:${code.toUpperCase()}`);
      if (!existingId && feed.network === 'tram') {
        existingId = findNearbyTramId(name, lat, lon);
      }

      if (existingId && stopsMap.has(existingId)) {
        const cur = stopsMap.get(existingId);
        cur.name = name;
        cur.lat = Number(lat.toFixed(6));
        cur.lon = Number(lon.toFixed(6));
      } else {
        const stablePrefix = feed.network === 'tram' ? 'tram' : feed.id;
        const newId = `${stablePrefix}:${code}`;
        stopsMap.set(newId, {
          id: newId,
          network: feed.network,
          code,
          name,
          lat: Number(lat.toFixed(6)),
          lon: Number(lon.toFixed(6)),
          lines: [],
          parentStation: null,
          source: feed.id
        });
        stopsByCodeNet.set(`${feed.network}:${code.toUpperCase()}`, newId);
      }
    }

    for (const rt of feed.routes) {
      const code = String(rt.route_short_name || rt.route_id || '').trim();
      if (!code) continue;
      const rawColor = String(rt.route_color || '').replace(/^#/, '').trim();
      routesByNetCode.set(`${feed.network}:${code.toUpperCase()}`, {
        name: String(rt.route_long_name || code).trim(),
        color: /^[0-9a-fA-F]{6}$/.test(rawColor) ? `#${rawColor.toUpperCase()}` : null
      });
    }
  }

  const updatedLines = (existingLinesDoc.lines || []).map(line => {
    const meta = routesByNetCode.get(`${line.network}:${String(line.code || '').toUpperCase()}`);
    if (!meta) return { ...line };
    return {
      ...line,
      color: meta.color || line.color
    };
  });

  return {
    stopsDoc: {
      version,
      stops: Array.from(stopsMap.values())
    },
    linesDoc: {
      version,
      lines: updatedLines,
      interchangeGroups: existingLinesDoc.interchangeGroups || []
    }
  };
}

async function main() {
  const prevManifest = fs.existsSync('manifest.json')
    ? JSON.parse(fs.readFileSync('manifest.json', 'utf8'))
    : { version: '2026-12-27', generatedAt: new Date().toISOString(), files: {} };
  const existingStopsDoc = JSON.parse(fs.readFileSync('stops.json', 'utf8'));
  const existingLinesDoc = JSON.parse(fs.readFileSync('lines.json', 'utf8'));
  const segBuf = fs.readFileSync('affectedSegments.json');

  const sourceStatus = {};
  const parsedFeeds = [];
  let hasFailure = false;

  for (const src of GTFS_SOURCES) {
    try {
      const res = await fetch(src.url, { headers: { 'User-Agent': 'bcn-transit-data/1.0' } });
      if (!res.ok) {
        hasFailure = true;
        sourceStatus[src.id] = { ok: false, status: res.status };
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const files = extractZipFiles(buf, ['stops.txt', 'routes.txt']);
      const stops = files['stops.txt'] ? parseCsv(files['stops.txt']) : [];
      const routes = files['routes.txt'] ? parseCsv(files['routes.txt']) : [];
      if (stops.length === 0 || routes.length === 0) {
        hasFailure = true;
        sourceStatus[src.id] = { ok: false, status: res.status, error: 'empty_stops_or_routes' };
        continue;
      }
      sourceStatus[src.id] = { ok: true, status: res.status, bytes: buf.byteLength, stops: stops.length, routes: routes.length };
      parsedFeeds.push({ ...src, stops, routes });
    } catch (err) {
      hasFailure = true;
      sourceStatus[src.id] = { ok: false, error: err.message };
    }
  }

  const nowIso = new Date().toISOString();
  if (hasFailure) {
    const staleManifest = {
      version: prevManifest.version,
      generatedAt: nowIso,
      stale: true,
      lastGoodAt: prevManifest.lastGoodAt || prevManifest.generatedAt || nowIso,
      sources: sourceStatus,
      files: prevManifest.files
    };
    fs.writeFileSync('manifest.json', JSON.stringify(staleManifest, null, 2) + '\n');
    console.error('One or more GTFS sources failed; preserving previous catalogs with stale:true:', sourceStatus);
    process.exitCode = 1;
    return;
  }

  const { stopsDoc, linesDoc } = regenerateFromFeeds(parsedFeeds, existingStopsDoc, existingLinesDoc, nowIso);
  const stopsOut = Buffer.from(JSON.stringify(stopsDoc));
  const linesOut = Buffer.from(JSON.stringify(linesDoc));
  fs.writeFileSync('stops.json', stopsOut);
  fs.writeFileSync('lines.json', linesOut);

  const puntBuf = fs.existsSync('puntualitat.json') ? fs.readFileSync('puntualitat.json') : Buffer.from('{}');
  const manifest = {
    version: nowIso.slice(0, 10),
    generatedAt: nowIso,
    stale: false,
    lastGoodAt: nowIso,
    attribution: 'FGC (CC BY 4.0), TRAM, AMB (Llei 37/2007), TMB (condicions TMB Open Data), gencat.cat i ATM',
    sources: sourceStatus,
    files: {
      'affectedSegments.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/affectedSegments.json',
        sha256: sha256(segBuf)
      },
      'stops.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/stops.json',
        sha256: sha256(stopsOut)
      },
      'lines.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/lines.json',
        sha256: sha256(linesOut)
      },
      'puntualitat.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/puntualitat.json',
        sha256: sha256(puntBuf)
      }
    }
  };
  fs.writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  console.log('Regenerated catalogs successfully:', manifest.version, sourceStatus);
}

if (process.argv[1] && process.argv[1].split(/[\\/]/).pop() === 'update-gtfs.mjs') {
  main();
}
