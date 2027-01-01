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

export const RENFE_GTFS_URL = 'https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip';
const RODALIES_CAT_CODES = new Set(['R1', 'R2', 'R2N', 'R2S', 'R3', 'R4', 'R7', 'R8', 'R11', 'R13', 'R14', 'R15', 'R16', 'R17', 'RG1', 'RL3', 'RL4', 'RT1', 'RT2']);

function parseHmsToMinutes(hms) {
  const parts = String(hms || '').trim().split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

export function buildRodaliesGtfsFromZip(buffer) {
  const files = extractZipFiles(buffer, ['routes.txt', 'stops.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt']);
  if (!files['routes.txt'] || !files['stops.txt'] || !files['trips.txt'] || !files['stop_times.txt'] || !files['calendar.txt']) {
    throw new Error('Renfe GTFS missing required txt files');
  }

  const trimRow = (row) => {
    const out = {};
    for (const [k, v] of Object.entries(row)) out[k.trim()] = String(v ?? '').trim();
    return out;
  };

  const routes = parseCsv(files['routes.txt']).map(trimRow);
  const routeCodeById = new Map();
  for (const r of routes) {
    const rid = r.route_id;
    const shortName = (r.route_short_name || '').toUpperCase();
    if (rid && (rid.startsWith('51T') || RODALIES_CAT_CODES.has(shortName))) {
      routeCodeById.set(rid, shortName);
    }
  }

  const tripsRaw = parseCsv(files['trips.txt']).map(trimRow);
  const catTrips = new Map();
  const usedServiceIds = new Set();
  for (const t of tripsRaw) {
    const code = routeCodeById.get(t.route_id);
    if (!code || !t.trip_id) continue;
    const numMatch = t.trip_id.match(/[A-Z](\d{5})/) || t.trip_id.match(/(\d{5})/);
    const trainNum = (t.trip_short_name || (numMatch ? numMatch[1] : t.trip_id)).trim();
    catTrips.set(t.trip_id, {
      line: code,
      tripId: trainNum,
      headsign: t.trip_headsign || '',
      serviceId: t.service_id || '',
      stops: []
    });
    if (t.service_id) usedServiceIds.add(t.service_id);
  }

  // Parse stop_times.txt line-by-line to keep memory low
  const stLines = files['stop_times.txt'].replace(/^\uFEFF/, '').split(/\r?\n/);
  const stHeaders = (stLines[0] || '').split(',').map(h => h.trim());
  const iTrip = stHeaders.indexOf('trip_id');
  const iDep = stHeaders.indexOf('departure_time');
  const iArr = stHeaders.indexOf('arrival_time');
  const iStop = stHeaders.indexOf('stop_id');
  const iSeq = stHeaders.indexOf('stop_sequence');
  for (let i = 1; i < stLines.length; i++) {
    const line = stLines[i];
    if (!line) continue;
    const cols = line.split(',');
    const tid = (cols[iTrip] || '').trim();
    const trip = catTrips.get(tid);
    if (!trip) continue;
    const stopId = (cols[iStop] || '').trim();
    const depMin = parseHmsToMinutes(cols[iDep] || cols[iArr]);
    const seq = Number((cols[iSeq] || '0').trim());
    if (stopId && depMin !== null) {
      trip.stops.push({ seq, stopId, depMin });
    }
  }

  const stopLookup = new Map();
  for (const s of parseCsv(files['stops.txt']).map(trimRow)) {
    if (s.stop_id) stopLookup.set(s.stop_id, s);
  }

  const stopIdxById = new Map();
  const stops = [];
  const coords = {};
  const ensureStopIdx = (stopId) => {
    if (stopIdxById.has(stopId)) return stopIdxById.get(stopId);
    const meta = stopLookup.get(stopId);
    if (!meta) return -1;
    const idx = stops.length;
    stopIdxById.set(stopId, idx);
    stops.push([stopId, meta.stop_name || stopId]);
    const lat = Number(meta.stop_lat);
    const lon = Number(meta.stop_lon);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      coords[stopId] = [Math.round(lat * 100000) / 100000, Math.round(lon * 100000) / 100000];
    }
    return idx;
  };

  const trips = [];
  for (const trip of catTrips.values()) {
    if (trip.stops.length < 2) continue;
    trip.stops.sort((a, b) => a.seq - b.seq);
    const pairs = [];
    for (const st of trip.stops) {
      const idx = ensureStopIdx(st.stopId);
      if (idx >= 0) pairs.push(idx, st.depMin);
    }
    if (pairs.length < 4) continue;
    const firstMin = pairs[1];
    const lastMin = pairs[pairs.length - 1];
    const durMin = Math.max(1, lastMin - firstMin);
    const lastStopName = stops[pairs[pairs.length - 2]]?.[1] || trip.headsign;
    trips.push([trip.line, trip.tripId, trip.headsign || lastStopName, durMin, pairs, trip.serviceId]);
  }

  const calendar = {};
  for (const c of parseCsv(files['calendar.txt']).map(trimRow)) {
    if (!c.service_id || !usedServiceIds.has(c.service_id)) continue;
    calendar[c.service_id] = {
      days: [
        Number(c.monday || 0),
        Number(c.tuesday || 0),
        Number(c.wednesday || 0),
        Number(c.thursday || 0),
        Number(c.friday || 0),
        Number(c.saturday || 0),
        Number(c.sunday || 0)
      ],
      start: c.start_date || '',
      end: c.end_date || ''
    };
  }

  const calendarDates = {};
  if (files['calendar_dates.txt']) {
    for (const cd of parseCsv(files['calendar_dates.txt']).map(trimRow)) {
      const sid = cd.service_id;
      const date = cd.date;
      const exType = cd.exception_type;
      if (!sid || !date || !usedServiceIds.has(sid)) continue;
      if (!calendarDates[sid]) calendarDates[sid] = { added: [], removed: [] };
      if (exType === '1') calendarDates[sid].added.push(date);
      else if (exType === '2') calendarDates[sid].removed.push(date);
    }
    for (const sid of Object.keys(calendarDates)) {
      if (calendarDates[sid].added.length === 0) delete calendarDates[sid].added;
      if (calendarDates[sid].removed.length === 0) delete calendarDates[sid].removed;
      if (!calendarDates[sid].added && !calendarDates[sid].removed) delete calendarDates[sid];
    }
  }

  if (stops.length < 100 || trips.length < 500) {
    throw new Error(`Unexpectedly small Rodalies GTFS output: stops=${stops.length}, trips=${trips.length}`);
  }
  return { stops, coords, calendar, calendarDates, trips };
}

export function buildTramSchedulesFromZips(buffers) {
  const trimRow = (row) => {
    const out = {};
    for (const [k, v] of Object.entries(row)) out[k.trim()] = String(v ?? '').trim();
    return out;
  };

  const stops = [];
  const coords = {};
  const stopIdxByGlobalKey = new Map();
  const calendar = {};
  const calendarDates = {};
  const trips = [];

  for (let feedIdx = 0; feedIdx < buffers.length; feedIdx++) {
    const files = extractZipFiles(buffers[feedIdx], ['routes.txt', 'stops.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt']);
    if (!files['routes.txt'] || !files['stops.txt'] || !files['trips.txt'] || !files['stop_times.txt']) {
      throw new Error(`TRAM GTFS[${feedIdx}] missing required txt files`);
    }

    const routes = parseCsv(files['routes.txt']).map(trimRow);
    const routeCodeById = new Map();
    for (const r of routes) {
      const rid = r.route_id;
      const shortName = (r.route_short_name || r.route_id || '').toUpperCase();
      if (rid && /^T\d+$/i.test(shortName)) {
        routeCodeById.set(rid, shortName);
      }
    }

    const prefix = `f${feedIdx}:`;
    const tripsRaw = parseCsv(files['trips.txt']).map(trimRow);
    const tramTrips = new Map();
    const usedServiceIds = new Set();
    for (const t of tripsRaw) {
      const code = routeCodeById.get(t.route_id);
      if (!code || !t.trip_id) continue;
      const sid = t.service_id ? `${prefix}${t.service_id}` : '';
      tramTrips.set(t.trip_id, {
        line: code,
        tripId: (t.trip_short_name || t.trip_id).trim(),
        headsign: t.trip_headsign || '',
        serviceId: sid,
        stops: []
      });
      if (sid) usedServiceIds.add(sid);
    }

    const stLines = files['stop_times.txt'].replace(/^\uFEFF/, '').split(/\r?\n/);
    const stHeaders = (stLines[0] || '').split(',').map(h => h.trim());
    const iTrip = stHeaders.indexOf('trip_id');
    const iDep = stHeaders.indexOf('departure_time');
    const iArr = stHeaders.indexOf('arrival_time');
    const iStop = stHeaders.indexOf('stop_id');
    const iSeq = stHeaders.indexOf('stop_sequence');
    for (let i = 1; i < stLines.length; i++) {
      const line = stLines[i];
      if (!line) continue;
      const cols = line.split(',');
      const tid = (cols[iTrip] || '').trim();
      const trip = tramTrips.get(tid);
      if (!trip) continue;
      const stopId = (cols[iStop] || '').trim();
      const depMin = parseHmsToMinutes(cols[iDep] || cols[iArr]);
      const seq = Number((cols[iSeq] || '0').trim());
      if (stopId && depMin !== null) {
        trip.stops.push({ seq, stopId, depMin });
      }
    }

    const stopLookup = new Map();
    for (const s of parseCsv(files['stops.txt']).map(trimRow)) {
      if (s.stop_id) stopLookup.set(s.stop_id, s);
    }

    const ensureStopIdx = (stopId) => {
      const globalKey = `${prefix}${stopId}`;
      if (stopIdxByGlobalKey.has(globalKey)) return stopIdxByGlobalKey.get(globalKey);
      const meta = stopLookup.get(stopId);
      if (!meta) return -1;
      const idx = stops.length;
      stopIdxByGlobalKey.set(globalKey, idx);
      stops.push([globalKey, meta.stop_name || stopId]);
      const lat = Number(meta.stop_lat);
      const lon = Number(meta.stop_lon);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        coords[globalKey] = [Math.round(lat * 100000) / 100000, Math.round(lon * 100000) / 100000];
      }
      return idx;
    };

    for (const trip of tramTrips.values()) {
      if (trip.stops.length < 2) continue;
      trip.stops.sort((a, b) => a.seq - b.seq);
      const pairs = [];
      for (const st of trip.stops) {
        const idx = ensureStopIdx(st.stopId);
        if (idx >= 0) pairs.push(idx, st.depMin);
      }
      if (pairs.length < 4) continue;
      const firstMin = pairs[1];
      const lastMin = pairs[pairs.length - 1];
      const durMin = Math.max(1, lastMin - firstMin);
      const lastStopName = stops[pairs[pairs.length - 2]]?.[1] || trip.headsign;
      trips.push([trip.line, trip.tripId, trip.headsign || lastStopName, durMin, pairs, trip.serviceId]);
    }

    if (files['calendar.txt']) {
      for (const c of parseCsv(files['calendar.txt']).map(trimRow)) {
        const sid = c.service_id ? `${prefix}${c.service_id}` : '';
        if (!sid || !usedServiceIds.has(sid)) continue;
        calendar[sid] = {
          days: [
            Number(c.monday || 0),
            Number(c.tuesday || 0),
            Number(c.wednesday || 0),
            Number(c.thursday || 0),
            Number(c.friday || 0),
            Number(c.saturday || 0),
            Number(c.sunday || 0)
          ],
          start: c.start_date || '',
          end: c.end_date || ''
        };
      }
    }

    if (files['calendar_dates.txt']) {
      for (const cd of parseCsv(files['calendar_dates.txt']).map(trimRow)) {
        const sid = cd.service_id ? `${prefix}${cd.service_id}` : '';
        const date = cd.date;
        const exType = cd.exception_type;
        if (!sid || !date || !usedServiceIds.has(sid)) continue;
        if (!calendarDates[sid]) calendarDates[sid] = { added: [], removed: [] };
        if (exType === '1') calendarDates[sid].added.push(date);
        else if (exType === '2') calendarDates[sid].removed.push(date);
      }
    }
  }

  for (const sid of Object.keys(calendarDates)) {
    if (calendarDates[sid].added.length === 0) delete calendarDates[sid].added;
    if (calendarDates[sid].removed.length === 0) delete calendarDates[sid].removed;
    if (!calendarDates[sid].added && !calendarDates[sid].removed) delete calendarDates[sid];
  }

  if (stops.length < 20 || trips.length < 100) {
    throw new Error(`Unexpectedly small TRAM GTFS output: stops=${stops.length}, trips=${trips.length}`);
  }
  return { stops, coords, calendar, calendarDates, trips };
}

/**
 * Linies de TRAM que passen per cada parada, calculades del GTFS.
 * Retorna Map<stop_code, Set<lineCode>>, per exemple 'A_GLR1' -> {T4,T5}.
 * Agrupa per estacio pare (parent_station): les linies de qualsevol andana
 * compten com a linies de la parada.
 */
export function buildTramStopLinesFromZips(buffers) {
  const trimRow = (row) => {
    const out = {};
    for (const [k, v] of Object.entries(row)) out[k.trim()] = String(v ?? '').trim();
    return out;
  };
  const linesByCode = new Map();
  for (const buf of buffers) {
    const files = extractZipFiles(buf, ['routes.txt', 'stops.txt', 'trips.txt', 'stop_times.txt']);
    if (!files['routes.txt'] || !files['stops.txt'] || !files['trips.txt'] || !files['stop_times.txt']) continue;

    const lineByRouteId = new Map();
    for (const r of parseCsv(files['routes.txt']).map(trimRow)) {
      const shortName = String(r.route_short_name || '').toUpperCase();
      if (r.route_id && /^T\d+$/.test(shortName)) lineByRouteId.set(r.route_id, shortName);
    }
    if (lineByRouteId.size === 0) continue;

    const lineByTripId = new Map();
    for (const t of parseCsv(files['trips.txt']).map(trimRow)) {
      const line = lineByRouteId.get(t.route_id);
      if (line && t.trip_id) lineByTripId.set(t.trip_id, line);
    }

    const codeByStopId = new Map();
    const keyByStopId = new Map();
    for (const s of parseCsv(files['stops.txt']).map(trimRow)) {
      if (!s.stop_id) continue;
      codeByStopId.set(s.stop_id, String(s.stop_code || '').toUpperCase());
      keyByStopId.set(s.stop_id, s.parent_station || s.stop_id);
    }

    const linesByKey = new Map();
    const stLines = files['stop_times.txt'].replace(/^\uFEFF/, '').split(/\r?\n/);
    const stHeaders = (stLines[0] || '').split(',').map(h => h.trim());
    const iTrip = stHeaders.indexOf('trip_id');
    const iStop = stHeaders.indexOf('stop_id');
    if (iTrip < 0 || iStop < 0) continue;
    for (let i = 1; i < stLines.length; i++) {
      const cols = stLines[i].split(',');
      const line = lineByTripId.get((cols[iTrip] || '').trim());
      if (!line) continue;
      const key = keyByStopId.get((cols[iStop] || '').trim());
      if (!key) continue;
      if (!linesByKey.has(key)) linesByKey.set(key, new Set());
      linesByKey.get(key).add(line);
    }

    for (const [stopId, key] of keyByStopId) {
      const code = codeByStopId.get(stopId);
      const set = linesByKey.get(key);
      if (!code || !set || set.size === 0) continue;
      if (!linesByCode.has(code)) linesByCode.set(code, new Set());
      const target = linesByCode.get(code);
      for (const line of set) target.add(line);
    }
  }
  return linesByCode;
}

/** Aplica les linies calculades a les parades de TRAM de stops.json. Retorna quantes n'ha canviat. */
export function applyTramStopLines(stopsDoc, linesByCode) {
  let changed = 0;
  for (const stop of stopsDoc.stops || []) {
    if (stop.network !== 'tram') continue;
    const codes = linesByCode.get(String(stop.code || '').toUpperCase());
    if (!codes || codes.size === 0) continue;
    const next = [...codes].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const prev = Array.isArray(stop.lines) ? stop.lines : [];
    if (next.length === prev.length && next.every((v, i) => v === prev[i])) continue;
    stop.lines = next;
    changed += 1;
  }
  return changed;
}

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
  const feedNetworks = new Set();
  for (const feed of parsedFeeds) {
    if (feed.network) feedNetworks.add(feed.network);
    const feedStopIdByRaw = new Map();
    for (const st of feed.stops) {
      const rawId = String(st.stop_id || '').trim();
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
        if (rawId) feedStopIdByRaw.set(rawId, existingId);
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
        if (rawId) feedStopIdByRaw.set(rawId, newId);
      }
    }

    // Build representative stop sequence per route_id if trips & stopTimes are available
    const routeStopsByRouteId = new Map();
    if (Array.isArray(feed.trips) && Array.isArray(feed.stopTimes) && feed.trips.length > 0 && feed.stopTimes.length > 0) {
      const tripToRoute = new Map();
      for (const tr of feed.trips) {
        if (tr.trip_id && tr.route_id) tripToRoute.set(String(tr.trip_id).trim(), String(tr.route_id).trim());
      }
      const seqByTrip = new Map();
      for (const st of feed.stopTimes) {
        const tid = String(st.trip_id || '').trim();
        if (!tripToRoute.has(tid)) continue;
        const mappedStop = feedStopIdByRaw.get(String(st.stop_id || '').trim());
        if (!mappedStop) continue;
        if (!seqByTrip.has(tid)) seqByTrip.set(tid, []);
        seqByTrip.get(tid).push({ seq: Number(st.stop_sequence || 0), stopId: mappedStop });
      }
      for (const [tid, list] of seqByTrip) {
        list.sort((a, b) => a.seq - b.seq);
        const rid = tripToRoute.get(tid);
        const ids = list.map(x => x.stopId);
        const prev = routeStopsByRouteId.get(rid);
        if (!prev || ids.length > prev.length) {
          routeStopsByRouteId.set(rid, ids);
        }
      }
    }

    for (const rt of feed.routes) {
      const routeId = String(rt.route_id || '').trim();
      const code = String(rt.route_short_name || rt.route_id || '').trim();
      if (!code) continue;
      const rawColor = String(rt.route_color || '').replace(/^#/, '').trim();
      const key = `${feed.network}:${code.toUpperCase()}`;
      routesByNetCode.set(key, {
        network: feed.network,
        code,
        name: String(rt.route_long_name || code).trim(),
        color: /^[0-9a-fA-F]{6}$/.test(rawColor) ? `#${rawColor.toUpperCase()}` : null,
        operator: String(feed.operator || feed.id || feed.network).toUpperCase(),
        source: feed.id,
        stops: routeStopsByRouteId.get(routeId) || []
      });
    }
  }

  // TRAM: el GTFS només publica un patró per línia (el més llarg) i, amb el tall de la Gran Via,
  // la T5 es queda sense el tram Glòries–Ciutadella. Aquestes llistes manades restitueixen el
  // recorregut complet; el tall ja ve declarat a affectedSegments.json i el client no el creua.
  const TRAM_STOP_OVERRIDES = {
    'tram:T5': {
      stops: ['tram:A_GORG', 'tram:T_SROC', 'tram:T_NKNS', 'tram:T_JOAN', 'tram:T_CATA', 'tram:T_PARC', 'tram:T_ALFS', 'tram:T_BSOS', 'tram:T_MRTI', 'tram:T_ESPR', 'tram:T_JAUM', 'tram:A_GLR1', 'tram:205', 'tram:204', 'tram:203', 'tram:202'],
      durations: [2, 1, 2, 2, 1, 1, 2, 1, 1, 1, 3, 2, 1, 2, 1],
    },
  };

  const existingKeys = new Set();
  const routeChanges = { added: [], disappeared: [] };

  const updatedLines = (existingLinesDoc.lines || []).map(line => {
    const key = `${line.network}:${String(line.code || '').toUpperCase()}`;
    existingKeys.add(key);
    const meta = routesByNetCode.get(key);
    if (!meta) {
      if (feedNetworks.has(line.network)) {
        routeChanges.disappeared.push(key);
        return { ...line, inactive: true };
      }
      return { ...line };
    }
    const next = {
      ...line,
      color: meta.color || line.color
    };
    const override = TRAM_STOP_OVERRIDES[key];
    if (override) {
      next.stops = override.stops;
      next.durations = override.durations;
    }
    if (next.inactive) delete next.inactive;
    return next;
  });

  for (const [key, meta] of routesByNetCode) {
    if (existingKeys.has(key)) continue;
    routeChanges.added.push(key);
    updatedLines.push({
      id: `${meta.network}-${meta.code.toLowerCase()}`,
      network: meta.network,
      code: meta.code,
      name: meta.name,
      color: meta.color || '#64748B',
      operator: meta.operator,
      source: meta.source || meta.network,
      stops: TRAM_STOP_OVERRIDES[key]?.stops || meta.stops,
      ...(TRAM_STOP_OVERRIDES[key] ? { durations: TRAM_STOP_OVERRIDES[key].durations } : {}),
      inactive: false
    });
  }

  // Cap línia pot sortir del catàleg sense els camps que el client (iOS) declara obligatoris:
  // si en falta un, el client rebutja el catàleg SENCER i es queda amb el vell.
  const sourceByNetwork = new Map(GTFS_SOURCES.map((s) => [s.network, s.id]));
  for (const line of updatedLines) {
    if (typeof line.source !== 'string' || line.source.trim() === '') {
      line.source = sourceByNetwork.get(line.network) || line.network;
    }
  }

  return {
    stopsDoc: {
      version,
      stops: Array.from(stopsMap.values())
    },
    linesDoc: {
      version,
      lines: updatedLines,
      interchangeGroups: existingLinesDoc.interchangeGroups || []
    },
    routeChanges
  };
}

// Añadido a update-gtfs.mjs
export const INTERURBAN_SOURCE = {
  id: "gencat",
  network: "interurban",
  operator: "Generalitat de Catalunya",
  url: "https://territori.gencat.cat/web/.content/home/serveis/visors-cartografia/bases-cartografiques/infraestructures-mobilitat/autobusos-interurbans/busos-interurbans-GTFS.zip",
};

const BCN_CENTER = [41.3874, 2.1686];
export const INTERURBAN_RADIUS_KM = 30;

function kmFromBcn(lat, lon) {
  const dLat = (lat - BCN_CENTER[0]) * 111;
  const dLon = (lon - BCN_CENTER[1]) * 83;
  return Math.hypot(dLat, dLon);
}

function splitLines(text) {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/);
}

export function buildInterurbanFromZip(buffer, radiusKm = INTERURBAN_RADIUS_KM) {
  const files = extractZipFiles(buffer, ["routes.txt", "stops.txt", "trips.txt", "stop_times.txt"]);
  for (const name of ["routes.txt", "stops.txt", "trips.txt", "stop_times.txt"]) {
    if (!files[name]) throw new Error(`gencat GTFS missing ${name}`);
  }
  const trimRow = (row) => { const out = {}; for (const [k, v] of Object.entries(row)) out[k.trim()] = String(v ?? "").trim(); return out; };

  // 1. Parades
  const stopsById = new Map();
  const nearStops = new Set();
  for (const s of parseCsv(files["stops.txt"]).map(trimRow)) {
    const lat = Number(s.stop_lat), lon = Number(s.stop_lon);
    if (!s.stop_id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    stopsById.set(s.stop_id, { id: s.stop_id, name: s.stop_name || s.stop_id, lat, lon });
    if (kmFromBcn(lat, lon) <= radiusKm) nearStops.add(s.stop_id);
  }

  // 2. Rutes i viatges
  const routeMeta = new Map();
  for (const r of parseCsv(files["routes.txt"]).map(trimRow)) {
    if (!r.route_id) continue;
    const m = /^\(([^)]+)\)/.exec(r.route_long_name || "");
    const code = (m ? m[1] : (r.route_short_name || "")).trim();
    if (!code) continue;
    routeMeta.set(r.route_id, {
      code,
      name: (r.route_long_name || code).replace(/^\([^)]+\)\s*/, "").trim() || code,
      color: /^[0-9A-Fa-f]{6}$/.test(r.route_color || "") ? `#${r.route_color.toUpperCase()}` : null,
    });
  }
  const tripInfo = new Map();
  for (const t of parseCsv(files["trips.txt"]).map(trimRow)) {
    if (!t.trip_id || !t.route_id) continue;
    tripInfo.set(t.trip_id, { routeId: t.route_id, dir: t.direction_id === "1" ? 1 : 0 });
  }

  // 3. Primera passada per stop_times: quines rutes toquen una parada propera
  const stLines = splitLines(files["stop_times.txt"]);
  const stHeaders = (stLines[0] || "").split(",").map((h) => h.trim());
  const iTrip = stHeaders.indexOf("trip_id");
  const iStop = stHeaders.indexOf("stop_id");
  const iSeq = stHeaders.indexOf("stop_sequence");
  const iDep = stHeaders.indexOf("departure_time");
  const iArr = stHeaders.indexOf("arrival_time");
  if ([iTrip, iStop, iSeq].some((i) => i < 0)) throw new Error("gencat stop_times missing columns");

  const selectedRoutes = new Set();
  for (let i = 1; i < stLines.length; i++) {
    const cols = stLines[i].split(",");
    if (!nearStops.has((cols[iStop] || "").trim())) continue;
    const info = tripInfo.get((cols[iTrip] || "").trim());
    if (info) selectedRoutes.add(info.routeId);
  }

  // 4. Segona passada: seqüència de parades per ruta i horaris per direcció
  const routeStopSeq = new Map();
  const departuresByRouteDir = new Map();
  const tripFirstMin = new Map();
  const toMin = (hms) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(hms || "");
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  for (let i = 1; i < stLines.length; i++) {
    const cols = stLines[i].split(",");
    const tripId = (cols[iTrip] || "").trim();
    const info = tripInfo.get(tripId);
    if (!info || !selectedRoutes.has(info.routeId)) continue;
    const stopId = (cols[iStop] || "").trim();
    const seq = Number((cols[iSeq] || "0").trim());
    const min = toMin(cols[iDep] || cols[iArr]);
    if (!routeStopSeq.has(info.routeId)) routeStopSeq.set(info.routeId, new Map());
    const seqMap = routeStopSeq.get(info.routeId);
    if (!seqMap.has(tripId)) seqMap.set(tripId, []);
    seqMap.get(tripId).push({ seq, stopId });
    if (min !== null) {
      // sortida = hora de la parada amb la seqüència més baixa de cada viatge
      const prev = tripFirstMin.get(tripId);
      if (!prev || seq < prev.seq) tripFirstMin.set(tripId, { seq, min, key: `${info.routeId}:${info.dir}` });
    }
  }

  for (const { min, key } of tripFirstMin.values()) {
    if (!departuresByRouteDir.has(key)) departuresByRouteDir.set(key, []);
    departuresByRouteDir.get(key).push(min);
  }

  const lines = [];
  const usedStops = new Set();
  const summary = [];
  for (const routeId of selectedRoutes) {
    const meta = routeMeta.get(routeId);
    if (!meta) continue;
    const trips = routeStopSeq.get(routeId);
    if (!trips || trips.size === 0) continue;
    let best = [];
    for (const seq of trips.values()) if (seq.length > best.length) best = seq;
    best.sort((a, b) => a.seq - b.seq);
    const stopIds = best.map((s) => s.stopId).filter((id) => stopsById.has(id));
    if (stopIds.length < 2) continue;
    for (const id of stopIds) usedStops.add(id);
    lines.push({
      code: meta.code,
      variant: "0",
      network: INTERURBAN_SOURCE.network,
      operator: INTERURBAN_SOURCE.operator,
      name: meta.name,
      color: meta.color || "#c8102e",
      source: INTERURBAN_SOURCE.id,
      stops: stopIds.map((id) => `gencat:${id}`),
    });
    for (const dir of [0, 1]) {
      const deps = (departuresByRouteDir.get(`${routeId}:${dir}`) || []).sort((a, b) => a - b);
      if (!deps.length) continue;
      summary.push({
        code: meta.code,
        dir,
        first: deps[0],
        last: deps[deps.length - 1],
        trips: deps.length,
        headway: deps.length > 1 ? Math.round((deps[deps.length - 1] - deps[0]) / (deps.length - 1)) : 0,
      });
    }
  }

  // 5. Parades finals
  const stops = [];
  for (const id of usedStops) {
    const s = stopsById.get(id);
    stops.push({
      id: `gencat:${id}`,
      network: INTERURBAN_SOURCE.network,
      code: id,
      name: s.name,
      lat: Number(s.lat.toFixed(6)),
      lon: Number(s.lon.toFixed(6)),
      lines: [],
      parentStation: null,
      source: INTERURBAN_SOURCE.id,
    });
  }
  // omplim lines de cada parada
  const stopById2 = new Map(stops.map((s) => [s.id, s]));
  for (const line of lines) {
    for (const sid of line.stops) {
      const st = stopById2.get(`gencat:${sid}`);
      if (st && !st.lines.includes(line.code)) st.lines.push(line.code);
    }
  }
  for (const st of stops) st.lines.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  return { lines, stops, summary, version: new Date().toISOString().slice(0, 10) };
}

// Una entrada per línia (xarxa + codi). Ens quedem el recorregut amb més parades, que és el que
// el client ja fa servir, i guardem els altres a `variants` per no perdre cap recorregut.
export function dedupeLines(lines) {
  const best = new Map();
  const order = [];
  for (const line of lines) {
    const key = `${String(line.network || '').toLowerCase()}:${String(line.code || '').toUpperCase()}`;
    const current = best.get(key);
    if (!current) {
      order.push(key);
      best.set(key, { ...line });
      continue;
    }
    const currentLen = (current.stops || []).length;
    const newLen = (line.stops || []).length;
    const winner = newLen > currentLen ? { ...line } : current;
    const loser = newLen > currentLen ? current : line;
    const variants = [...(winner.variants || [])];
    variants.push({ stops: loser.stops || [], durations: loser.durations || [] });
    winner.variants = variants;
    best.set(key, winner);
  }
  return order.map((k) => best.get(k));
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
  const tramZipBuffers = [];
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
      if (src.network === 'tram') tramZipBuffers.push(buf);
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

  let rodaliesGtfsDoc = null;
  try {
    const rRes = await fetch(RENFE_GTFS_URL, { headers: { 'User-Agent': 'bcn-transit-data/1.0' } });
    if (!rRes.ok) {
      hasFailure = true;
      sourceStatus.renfe = { ok: false, status: rRes.status };
    } else {
      const rBuf = Buffer.from(await rRes.arrayBuffer());
      rodaliesGtfsDoc = buildRodaliesGtfsFromZip(rBuf);
      sourceStatus.renfe = {
        ok: true,
        status: rRes.status,
        bytes: rBuf.byteLength,
        stops: rodaliesGtfsDoc.stops.length,
        trips: rodaliesGtfsDoc.trips.length,
        calendars: Object.keys(rodaliesGtfsDoc.calendar).length
      };
    }
  } catch (err) {
    hasFailure = true;
    sourceStatus.renfe = { ok: false, error: err.message };
  }

  let tramSchedulesDoc = null;
  let tramStopLines = null;
  if (!hasFailure && tramZipBuffers.length > 0) {
    try {
      tramSchedulesDoc = buildTramSchedulesFromZips(tramZipBuffers);
      tramStopLines = buildTramStopLinesFromZips(tramZipBuffers);
      sourceStatus.tramSchedules = {
        ok: true,
        stops: tramSchedulesDoc.stops.length,
        trips: tramSchedulesDoc.trips.length,
        calendarDates: Object.keys(tramSchedulesDoc.calendarDates).length
      };
    } catch (err) {
      hasFailure = true;
      sourceStatus.tramSchedules = { ok: false, error: err.message };
    }
  }

  // Interurbans de la Generalitat: xarxa pròpia. Si falla, no atura la resta del catàleg.
  let interurbanDoc = null;
  try {
    const iRes = await fetch(INTERURBAN_SOURCE.url, {
      headers: { "User-Agent": "bcn-transit-data/1.0" },
    });
    if (!iRes.ok) {
      sourceStatus.interurban = { ok: false, status: iRes.status };
    } else {
      const iBuf = Buffer.from(await iRes.arrayBuffer());
      interurbanDoc = buildInterurbanFromZip(iBuf);
      sourceStatus.interurban = {
        ok: true,
        status: iRes.status,
        lines: interurbanDoc.lines.length,
        stops: interurbanDoc.stops.length,
      };
    }
  } catch (err) {
    sourceStatus.interurban = { ok: false, error: err.message };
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

  const { stopsDoc, linesDoc, routeChanges } = regenerateFromFeeds(parsedFeeds, existingStopsDoc, existingLinesDoc, nowIso);
  if (tramStopLines && tramStopLines.size > 0) {
    const changedTramStops = applyTramStopLines(stopsDoc, tramStopLines);
    if (changedTramStops > 0) console.log(`TRAM: linies actualitzades a ${changedTramStops} parades`);
  }
  if (interurbanDoc) {
    const lineKeys = new Set(linesDoc.lines.map((l) => `${l.network}:${String(l.code).toUpperCase()}`));
    for (const line of interurbanDoc.lines) {
      const key = `interurban:${line.code.toUpperCase()}`;
      if (!lineKeys.has(key)) {
        linesDoc.lines.push(line);
        lineKeys.add(key);
      }
    }
    const stopIds = new Set(stopsDoc.stops.map((s) => s.id));
    for (const stop of interurbanDoc.stops) {
      if (!stopIds.has(stop.id)) {
        stopsDoc.stops.push(stop);
        stopIds.add(stop.id);
      }
    }
  }
  // Guard: no publiquem cap catàleg que el client no pugui desxifrar.
  linesDoc.lines = dedupeLines(linesDoc.lines);
  const REQUIRED_LINE_FIELDS = ['code', 'network', 'name', 'color', 'operator', 'source'];
  const invalidLines = linesDoc.lines.filter((l) =>
    REQUIRED_LINE_FIELDS.some((f) => typeof l[f] !== 'string' || l[f].trim() === '')
  );
  if (invalidLines.length > 0) {
    console.error(
      'Catàleg de línies invàlid: camps obligatoris absents a',
      invalidLines.length,
      'línies',
      invalidLines.slice(0, 8).map((l) => `${l.network}:${l.code}`)
    );
    fs.writeFileSync('manifest.json', JSON.stringify({
      ...prevManifest,
      generatedAt: nowIso,
      stale: true,
      lastGoodAt: prevManifest.lastGoodAt || prevManifest.generatedAt || nowIso,
      sources: sourceStatus
    }, null, 2) + '\n');
    process.exitCode = 1;
    return;
  }

  const stopsOut = Buffer.from(JSON.stringify(stopsDoc));
  const linesOut = Buffer.from(JSON.stringify(linesDoc));
  const rodaliesOut = Buffer.from(JSON.stringify(rodaliesGtfsDoc));
  const tramOut = Buffer.from(JSON.stringify(tramSchedulesDoc));
  const interurbanSummaryOut = Buffer.from(JSON.stringify({
    version: nowIso.slice(0, 10),
    source: "Generalitat de Catalunya. Departament de Territori, Habitatge i Transició Ecològica",
    licence: "Llicència oberta d'ús d'informació - Catalunya",
    summary: interurbanDoc ? interurbanDoc.summary : [],
  }));
  fs.writeFileSync('stops.json', stopsOut);
  fs.writeFileSync('lines.json', linesOut);
  fs.writeFileSync('rodaliesGtfs.json', rodaliesOut);
  fs.writeFileSync('tramSchedules.json', tramOut);
  fs.writeFileSync('interurbanSummary.json', interurbanSummaryOut);

  const puntBuf = fs.existsSync('puntualitat.json') ? fs.readFileSync('puntualitat.json') : Buffer.from('{}');
  const warnings = [];
  if (routeChanges.added.length > 0) {
    warnings.push(`Rutes noves detectades: ${routeChanges.added.join(', ')}`);
  }
  if (routeChanges.disappeared.length > 0) {
    warnings.push(`Rutes marcades com a inactives: ${routeChanges.disappeared.join(', ')}`);
  }

  const manifest = {
    version: nowIso.slice(0, 10),
    generatedAt: nowIso,
    stale: false,
    lastGoodAt: nowIso,
    attribution: 'FGC (CC BY 4.0), TRAM, AMB (Llei 37/2007), TMB (condicions TMB Open Data), Renfe, gencat.cat i ATM',
    sources: sourceStatus,
    routeChanges,
    ...(warnings.length > 0 ? { warnings } : {}),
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
      },
      'rodaliesGtfs.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/rodaliesGtfs.json',
        sha256: sha256(rodaliesOut)
      },
      'tramSchedules.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/tramSchedules.json',
        sha256: sha256(tramOut)
      },
      'interurbanSummary.json': {
        url: 'https://aitorsantafe.github.io/bcn-transit-data/interurbanSummary.json',
        sha256: sha256(interurbanSummaryOut)
      }
    }
  };
  fs.writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  console.log('Regenerated catalogs successfully:', manifest.version, sourceStatus);
}

if (process.argv[1] && process.argv[1].split(/[\\/]/).pop() === 'update-gtfs.mjs') {
  main();
}
