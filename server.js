import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { extractText as extractPdfText } from 'unpdf';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SITE_DIR = path.join(__dirname, 'site');
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const SM_BASE = 'https://sportmail.ru';
const GH_LIVE_URL =
  'https://raw.githubusercontent.com/aliakseiivanko-lab/khl-stats/live/live.json';

const ALIAS = {
  'торпедо нн': 'Торпедо',
  'шанхай дрэгонс': 'Драконы',
  'шанхайские драконы': 'Драконы',
  'сочи': 'ХК Сочи',
  'хк сочи': 'ХК Сочи',
  'динамо москва': 'Динамо М',
  'динамо мск': 'Динамо М',
  'динамо м': 'Динамо М',
  'динамо минск': 'Динамо Мн',
  'динамо мн': 'Динамо Мн',
  'металлург': 'Металлург Мг',
  'металлург магнитогорск': 'Металлург Мг',
  'металлург мг': 'Металлург Мг',
  'салават юлаев': 'Салават Юлаев',
  'ак барс': 'Ак Барс',
};

const fileJsonCache = new Map();
function readJsonCached(filePath) {
  try {
    const st = fs.statSync(filePath);
    const hit = fileJsonCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    fileJsonCache.set(filePath, { mtimeMs: st.mtimeMs, data });
    return data;
  } catch {
    return null;
  }
}

function loadKnownTeams() {
  const data = readJsonCached(path.join(SITE_DIR, 'data', 'matches.json'));
  if (!data) return Object.values(ALIAS);
  if (!data._knownTeams) {
    const set = new Set();
    for (const m of data.matches || []) {
      if (m.home) set.add(m.home);
      if (m.away) set.add(m.away);
    }
    data._knownTeams = [...set].sort();
  }
  return data._knownTeams;
}

function loadOfficialMatchSet() {
  const data = readJsonCached(path.join(SITE_DIR, 'data', 'matches.json'));
  if (!data) return new Set();
  if (!data._officialSet) {
    const set = new Set();
    for (const m of data.matches || []) {
      if (m.date && m.home && m.away) set.add(`${m.date}|${m.home}|${m.away}`);
    }
    data._officialSet = set;
  }
  return data._officialSet;
}

const KHL_STAT_KEYS = ['sog', 'fo', 'fo_all', 'pen', 'pim', 'pp_goals', 'pp_opps', 'shg', 'blk', 'hit'];
function mergeStatKeys(dst, src) {
  if (!dst || !src) return;
  for (const k of KHL_STAT_KEYS) {
    if (dst[k] == null && src[k] != null) dst[k] = src[k];
  }
}

function loadScheduleByDate(dateStr) {
  const data = readJsonCached(path.join(SITE_DIR, 'data', 'schedule.json'));
  if (!data) return [];
  return (data.games || []).filter((g) => g.d === dateStr);
}

function mskDateInfo(offsetDays = 0) {
  const now = new Date(Date.now() + 3 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return now.toISOString().slice(0, 10);
}

function normTeam(name, known) {
  if (!name) return null;
  const n = String(name).trim().replace(/[«»"]/g, '').replace(/\s+/g, ' ').toLowerCase();
  if (ALIAS[n]) return ALIAS[n];
  for (const k of known) {
    if (k.toLowerCase() === n) return k;
  }
  for (const k of known) {
    const kl = k.toLowerCase();
    if (n.startsWith(kl) || kl.startsWith(n)) return k;
  }
  return name.trim();
}

function parseClockSec(t) {
  const m = String(t || '').match(/^(\d{1,3}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function parseMatchAjax(id, payload, homeHint, awayHint, known) {
  const data = payload?.data;
  const d = data?.details;
  if (!d || !Array.isArray(d.teams) || d.teams.length !== 2) return null;

  const dtInfo = d.match_info?.datetime || {};
  const rawDt = String(dtInfo.datetime || '');
  const isoDate = /^\d{4}-\d{2}-\d{2}/.test(rawDt)
    ? rawDt.slice(0, 10)
    : (() => {
        const m = String(dtInfo.date || '').match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
        return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
      })();

  const home = normTeam(d.teams[0].name, known) || homeHint;
  const away = normTeam(d.teams[1].name, known) || awayHint;
  if (!home || !away) return null;

  const s0 = String(d.teams[0].score ?? '');
  const s1 = String(d.teams[1].score ?? '');
  const hasScore = /^\d+$/.test(s0) && /^\d+$/.test(s1);
  const score = hasScore ? [Number(s0), Number(s1)] : [0, 0];

  const st = d.status || {};
  const played = Boolean(st.is_played);
  const online = Boolean(st.is_online);
  const stRaw = `${st.short || ''} ${st.descr || ''}`;
  const inProgressText = /период|перерыв|овертайм|буллит|идёт|идет/i.test(stRaw);
  const started = played || online || inProgressText || hasScore;
  const finished = played;
  const live = (online || inProgressText) && !played;
  const extra = String(d.extra || '').trim();
  const isOT = /ОТ|OT/i.test(extra);
  const isSO = /Б|БУЛ|SO/i.test(extra);

  let statusText = st.descr || st.short || '';
  if (finished) {
    statusText = isSO ? 'Завершён (Б)' : isOT ? 'Завершён (ОТ)' : 'Матч завершён';
  } else if (live) {
    statusText = st.short && st.short !== 'не начался' ? st.short : 'Идёт матч';
  } else if (!started) {
    statusText = 'Не начался';
  }

  const periodsText = d.score_info?.[0]?.text || '';
  const periods = periodsText
    ? periodsText
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : undefined;

  const events = [];
  const stats = [];
  const tabs = Array.isArray(data.tabs) ? data.tabs : [];

  for (const tab of tabs) {
    const items = tab?.content?.items || tab?.data?.tables;
    if (!Array.isArray(items)) continue;
    for (const block of items) {
      if (block?.type === 'periods' && Array.isArray(block.tbody)) {
        const perMatch = String(block.title || '').match(/(\d)/);
        const perNum = /овертайм/i.test(block.title || '')
          ? 4
          : /буллит/i.test(block.title || '')
            ? 5
            : perMatch
              ? Number(perMatch[1])
              : undefined;
        for (const row of block.tbody) {
          const cells = Array.isArray(row?.cells) ? row.cells : [];
          const timeCell = cells.find((c) => c.type === 'text' && /^\d{1,3}:\d{2}$/.test(c.text || ''));
          const iconCell = cells.find((c) => c.type === 'icon');
          const textCell = cells.find((c) => c.type === 'text' && c !== timeCell && c.text);
          if (!timeCell && !textCell) continue;
          const icon = String(iconCell?.icon || '');
          const side = row?.options?.reverse ? 1 : 0;
          const timeStr = timeCell?.text || '';
          const player = String(textCell?.text || '').trim();
          const info = String(textCell?.info || '').trim();

          if (icon.includes('goal')) {
            const sit = icon.includes('emptyplus')
              ? 'большинство, п.в.'
              : icon.includes('emptyminus')
                ? 'меньшинство, п.в.'
                : icon.includes('empty')
                  ? 'пустые ворота'
                  : icon.includes('plus')
                    ? 'большинство'
                    : icon.includes('minus')
                      ? 'меньшинство'
                      : icon.includes('bullet')
                        ? 'буллит'
                        : '';
            events.push({
              t: timeStr,
              per: perNum,
              k: 'goal',
              h: side,
              p: player,
              a: info,
              sit,
            });
          } else if (icon.includes('removal')) {
            const minM = icon.match(/(\d+)/);
            events.push({
              t: timeStr,
              per: perNum,
              k: 'pen',
              h: side,
              team: side ? away : home,
              p: player || 'Командный штраф',
              m: minM ? Number(minM[1]) : 2,
              d: info,
            });
          }
        }
      } else if (block?.type === 'stats' && Array.isArray(block.items)) {
        for (const it of block.items) {
          if (it?.title && it.team1 != null && it.team2 != null) {
            stats.push([
              String(it.title),
              String(it.team1.value ?? it.team1),
              String(it.team2.value ?? it.team2),
            ]);
          }
        }
      }
    }
  }

  // Fill running goal score [home, away] in chronological order
  events.sort((a, b) => parseClockSec(a.t) - parseClockSec(b.t) || (a.per || 0) - (b.per || 0));
  let hg = 0;
  let ag = 0;
  for (const ev of events) {
    if (ev.k === 'goal' && !ev.s) {
      if (ev.h === 0) hg += 1;
      else if (ev.h === 1) ag += 1;
      ev.s = [hg, ag];
    }
  }

  // Fallback to posts (root or translation tab) if tabs didn't populate events
  const postsSrc = data.posts || tabs.find((t) => t?.alias === 'translation')?.data?.posts;
  if (!events.length && postsSrc) {
    const postLists = Object.values(postsSrc).filter(Array.isArray);
    for (const list of postLists) {
      for (const it of list) {
        if (!it?.text || !/^\d{1,3}:\d{2}$/.test(String(it.time || ''))) continue;
        const icon = String(it.icon || '');
        if (it.type === 'goal') {
          const scM = String(it.text.score || '').match(/(\d+)\s*:\s*(\d+)/);
          if (!scM) continue;
          const ass = [it.text.player1, it.text.player2].filter(Boolean).join(', ');
          const sit = icon.includes('emptyplus')
            ? 'большинство, п.в.'
            : icon.includes('emptyminus')
              ? 'меньшинство, п.в.'
              : icon.includes('empty')
                ? 'пустые ворота'
                : icon.includes('plus')
                  ? 'большинство'
                  : icon.includes('minus')
                    ? 'меньшинство'
                    : icon.includes('bullet')
                      ? 'буллит'
                      : '';
          events.push({
            t: String(it.time),
            per: Number(it.period) || undefined,
            k: 'goal',
            s: [Number(scM[1]), Number(scM[2])],
            p: String(it.text.player || '').trim(),
            a: ass,
            ...(sit ? { sit } : {}),
          });
        } else if (it.type === 'penalty') {
          const minM = String(it.text.descr || '').match(/\d+/);
          events.push({
            t: String(it.time),
            per: Number(it.period) || undefined,
            k: 'pen',
            p: String(it.text.player || 'Командный штраф').trim(),
            m: minM ? Number(minM[0]) : 2,
          });
        }
      }
    }
    events.sort((a, b) => parseClockSec(a.t) - parseClockSec(b.t) || (a.per || 0) - (b.per || 0));
  }

  const pens = events.filter((e) => e.k === 'pen' && (e.h === 0 || e.h === 1));
  const pen = pens.length
    ? [pens.filter((e) => e.h === 0).length, pens.filter((e) => e.h === 1).length]
    : undefined;
  const pim = pens.length
    ? [
        pens.filter((e) => e.h === 0).reduce((s, e) => s + (e.m || 2), 0),
        pens.filter((e) => e.h === 1).reduce((s, e) => s + (e.m || 2), 0),
      ]
    : undefined;

  const rec = {
    id: Number(id),
    source: 'sportmail',
    home,
    away,
    date: isoDate,
    time: dtInfo.time ? String(dtInfo.time).slice(0, 5) : undefined,
    score,
    live,
    started,
    finished,
    ot: isOT || isSO,
    so: isSO,
    status: statusText,
    ...(periods && periods.length ? { periods } : {}),
    ...(events.length ? { events } : {}),
    ...(stats.length ? { stats } : {}),
    ...(pen ? { pen } : {}),
    ...(pim ? { pim } : {}),
    ...(d.match_info?.arena?.title ? { arena: d.match_info.arena.title } : {}),
    ...(d.match_info?.audience ? { att: d.match_info.audience } : {}),
    ...(!hasScore && live ? { nodata: true } : {}),
  };

  return rec;
}

const khlCookieJar = new Map();
const khlPdfCache = {
  map: new Map(),      // `${date}|${home}|${away}` -> gid
  stats: new Map(),    // gid -> { ts, final, data }
  lastScan: 0,
};
const KHL_PDF_HDR = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/pdf,application/xhtml+xml,text/html;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
  Referer: 'https://www.khl.ru/',
};
const KHL_MONTHS = {
  января: '01', февраля: '02', марта: '03', апреля: '04', мая: '05', июня: '06',
  июля: '07', августа: '08', сентября: '09', октября: '10', ноября: '11', декабря: '12',
};

async function fetchKhlPdf(gid, timeoutMs = 5500) {
  let u = `https://www.khl.ru/pdf/1436/${gid}/game-${gid}-ru.pdf`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let i = 0; i < 6; i += 1) {
      const ck = [...khlCookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetch(u, {
        headers: { ...KHL_PDF_HDR, ...(ck ? { Cookie: ck } : {}) },
        redirect: 'manual',
        signal: controller.signal,
      });
      for (const c of res.headers.getSetCookie?.() || []) {
        const kv = c.split(';')[0];
        const eq = kv.indexOf('=');
        if (eq > 0) khlCookieJar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) return null;
        u = new URL(loc, u).href;
        continue;
      }
      if (res.status === 404 || !res.ok) return null;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (new TextDecoder().decode(buf.slice(0, 5)) !== '%PDF-') return null;
      return buf;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function parseKhlLivePdf(gid, known) {
  const buf = await fetchKhlPdf(gid);
  if (!buf) return null;
  try {
    const { text } = await extractPdfText(buf, { mergePages: true });
    const t = String(text || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
    const md = t.match(/(\d{1,2})\s+([а-яё]+)\s+(\d{4})\s*г/i);
    if (!md) return null;
    const mm = KHL_MONTHS[md[2].toLowerCase()];
    if (!mm) return null;
    const date = `${md[3]}-${mm}-${md[1].padStart(2, '0')}`;
    const mh = t.match(/Игра\s+\d+\s+Домашняя\s+игра\s+\d+/);
    const ma = t.match(/Игра\s+\d+\s+Гостевая\s+игра/);
    if (!mh || !ma || mh.index >= ma.index) return null;
    const awayRaw = t.slice(mh.index + mh[0].length, ma.index).trim();
    const pre = t.slice(Math.max(0, mh.index - 60), mh.index).trim();
    const homeRaw = pre.split(/\d+\s+/).pop()?.trim() || '';
    const home = normTeam(homeRaw, known);
    const away = normTeam(awayRaw, known);
    if (!home || !away) return null;

    const data = {};
    const sog = t.match(/БРОСКИ[\s\S]*?ВСЕГО\s+ВСЕГО\s+(\d+)\s*-\s*(\d+)\s+(\d+)\s*-\s*(\d+)/);
    if (sog) data.sog = [Number(sog[2]), Number(sog[4])];
    const fo = t.match(/ВБРАСЫВАНИЯ[\s\S]*?ВСЕГО\s+ВСЕГО\s+(\d+)\s*-\s*(\d+)\s*\/\s*\d+\s*%\s+(\d+)\s*-\s*(\d+)\s*\/\s*\d+\s*%/);
    if (fo) {
      data.fo = [Number(fo[1]), Number(fo[3])];
      data.fo_all = [Number(fo[2]), Number(fo[4])];
    }
    const pen = t.match(/Итого\s*\(У-Штр\)\s*(\d+)\s*\/\s*(\d+)\s+Итого\s*\(У-Штр\)\s*(\d+)\s*\/\s*(\d+)/);
    if (pen) {
      data.pen = [Number(pen[1]), Number(pen[3])];
      data.pim = [Number(pen[2]), Number(pen[4])];
    }
    const pp = t.match(/Большинство\s*\(Голы-Попытки\/Время\)\s*(\d+)\s*-\s*(\d+)\s*\/\s*[\d:]+\s+Большинство\s*\(Голы-Попытки\/Время\)\s*(\d+)\s*-\s*(\d+)\s*\//);
    if (pp) {
      data.pp_goals = [Number(pp[1]), Number(pp[3])];
      data.pp_opps = [Number(pp[2]), Number(pp[4])];
    }
    const shg = t.match(/МЕНЬШИНСТВО\s*\(Голы\)[\s\S]*?((?:\d+\s+){7}\d+)/);
    if (shg) {
      const nums = shg[1].trim().split(/\s+/).map(Number);
      if (nums.length === 8) data.shg = [nums[3], nums[7]];
    }
    const team = t.match(/КОМАНДНЫЕ ПОКАЗАТЕЛИ[\s\S]*?(\d+)\s+(\d+)\s+(?:\d+:\d+\s+)?(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+:\d+\s+)?(\d+)\s+(\d+)\s+(\d+)/);
    if (team) {
      data.blk = [Number(team[1]), Number(team[6])];
      data.hit = [Number(team[2]), Number(team[7])];
    }
    const isFinal = /Окончание матча:\s*\d{1,2}:\d{2}/.test(t);
    return { date, home, away, final: isFinal, data };
  } catch (err) {
    console.warn(`[live] khl PDF ${gid} parse error:`, err?.message || err);
    return null;
  }
}

function getKhlAnchorId() {
  const gstore = readJsonCached(path.join(__dirname, 'data', '1436', 'games.json'));
  if (!gstore || typeof gstore !== 'object') return 902399;
  const dated = Object.entries(gstore)
    .filter(([, r]) => r && !r.bad && r.date)
    .map(([k, r]) => ({ id: Number(k), d: r.date }))
    .sort((a, b) => a.d.localeCompare(b.d) || a.id - b.id);
  if (!dated.length) return 902399;
  const recent = dated.slice(-20).map((x) => x.id).sort((a, b) => a - b);
  const med = recent[Math.floor(recent.length / 2)];
  const normal = dated.map((x) => x.id).filter((id) => id <= med + 100);
  return normal.length ? Math.max(...normal) : med;
}

async function enrichGamesWithKhlPdfStats(games, known) {
  if (!games.length) return;
  const now = Date.now();
  const needScan = games.some((g) => !khlPdfCache.map.has(`${g.date}|${g.home}|${g.away}`));
  if (needScan && now - khlPdfCache.lastScan > 180_000) {
    khlPdfCache.lastScan = now;
    const anchor = getKhlAnchorId();
    const mappedIds = new Set(khlPdfCache.map.values());
    const cands = [];
    for (let gid = anchor + 1; gid <= anchor + 18; gid += 1) {
      if (!mappedIds.has(gid)) cands.push(gid);
    }
    if (cands.length && khlCookieJar.size === 0) {
      const firstGid = cands.shift();
      const first = await parseKhlLivePdf(firstGid, known);
      if (first) {
        khlPdfCache.map.set(`${first.date}|${first.home}|${first.away}`, firstGid);
        khlPdfCache.stats.set(firstGid, { ts: now, final: first.final, data: first.data });
      }
    }
    const found = await Promise.allSettled(cands.map(async (gid) => ({ gid, parsed: await parseKhlLivePdf(gid, known) })));
    for (const r of found) {
      if (r.status !== 'fulfilled' || !r.value?.parsed) continue;
      const { gid, parsed } = r.value;
      khlPdfCache.map.set(`${parsed.date}|${parsed.home}|${parsed.away}`, gid);
      khlPdfCache.stats.set(gid, { ts: now, final: parsed.final, data: parsed.data });
    }
  }

  const toFetch = [];
  for (const g of games) {
    const gid = khlPdfCache.map.get(`${g.date}|${g.home}|${g.away}`);
    if (!gid) continue;
    const cached = khlPdfCache.stats.get(gid);
    if (cached && (cached.final || (!g.live && now - cached.ts < 180_000) || now - cached.ts < 45_000)) {
      continue;
    }
    toFetch.push(gid);
  }
  if (toFetch.length) {
    const fetched = await Promise.allSettled(toFetch.map(async (gid) => ({ gid, parsed: await parseKhlLivePdf(gid, known) })));
    for (const r of fetched) {
      if (r.status === 'fulfilled' && r.value?.parsed) {
        const { gid, parsed } = r.value;
        const prevData = khlPdfCache.stats.get(gid)?.data;
        const nextData = { ...(prevData || {}), ...parsed.data };
        khlPdfCache.stats.set(gid, { ts: now, final: parsed.final, data: nextData });
      }
    }
  }

  for (const g of games) {
    const gid = khlPdfCache.map.get(`${g.date}|${g.home}|${g.away}`);
    if (!gid) continue;
    const cached = khlPdfCache.stats.get(gid);
    if (!cached?.data) continue;
    Object.assign(g, cached.data);
  }
}

const liveCache = {
  payload: { updated: null, source: 'none', games: [] },
  fetchedAt: 0,
  links: [],
  linksFetchedAt: 0,
  idMeta: new Map(),
  changedMap: new Map(),
  inFlight: null,
};

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url, headers = {}, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function getSportmailMatchIds() {
  const now = Date.now();
  if (liveCache.links.length && now - liveCache.linksFetchedAt < 3 * 60 * 1000) {
    return liveCache.links;
  }
  const html = await fetchTextWithTimeout(
    `${SM_BASE}/hockey-khl/?_=${now}`,
    {
      'User-Agent': UA,
      'Accept-Language': 'ru-RU,ru;q=0.9',
      'Cache-Control': 'no-cache',
    },
    8000
  );
  const found = html.match(/\/hockey-khl\/407\/match\/(\d+)\//g) || [];
  const ids = [...new Set(found.map((s) => s.match(/(\d+)\/$/)?.[1]).filter(Boolean))];
  if (ids.length) {
    liveCache.links = ids;
    liveCache.linksFetchedAt = now;
  }
  return liveCache.links;
}

async function refreshLiveCache() {
  const known = loadKnownTeams();
  const officialSet = loadOfficialMatchSet();
  const today = mskDateInfo(0);
  const yesterday = mskDateInfo(-1);
  const todaySched = loadScheduleByDate(today);
  const schedTimeMap = new Map(todaySched.map((g) => [`${g.h}|${g.a}`, g.t]));
  const games = [];
  const idsToFetch = [];
  let source = 'sportmail';
  let okCount = 0;

  try {
    const prevLinksAt = liveCache.linksFetchedAt;
    const ids = await getSportmailMatchIds();
    // Periodically clear non-today/yesterday metadata when links list refreshes
    if (liveCache.linksFetchedAt !== prevLinksAt) {
      for (const [id, meta] of liveCache.idMeta.entries()) {
        if (meta.date !== today && meta.date !== yesterday) {
          liveCache.idMeta.delete(id);
        }
      }
    }
    const nowPre = Date.now();
    const keptYesterday = [];
    for (const id of ids.slice(0, 36)) {
      const meta = liveCache.idMeta.get(id);
      if (!meta || meta.date === today || meta.date === '') {
        idsToFetch.push(id);
      } else if (meta.date === yesterday) {
        // Skip yesterday's games that already have official protocols in matches.json
        if (meta.finished && meta.offKey && officialSet.has(meta.offKey)) {
          continue;
        }
        const prevG = liveCache.payload.games.find((g) => String(g.id) === String(id));
        if (meta.finished && prevG && nowPre - (meta.checkedAt || 0) < 5 * 60 * 1000) {
          keptYesterday.push(prevG);
        } else {
          idsToFetch.push(id);
        }
      }
    }
    // Always include any currently tracked live game IDs even if absent from page HTML
    for (const g of liveCache.payload.games) {
      if (g.live && g.id && !idsToFetch.includes(String(g.id))) {
        idsToFetch.push(String(g.id));
      }
    }

    const settled = [];
    const BATCH = 8;
    for (let i = 0; i < idsToFetch.length; i += BATCH) {
      const chunk = idsToFetch.slice(i, i + BATCH);
      const part = await Promise.allSettled(
        chunk.map(async (id) => {
          const aj = await fetchJsonWithTimeout(
            `${SM_BASE}/ajax/hockey-khl/407/match/${id}/?_=${Date.now()}`,
            {
              'User-Agent': UA,
              'X-Requested-With': 'XMLHttpRequest',
              'Cache-Control': 'no-cache',
              Pragma: 'no-cache',
              Referer: `${SM_BASE}/hockey-khl/407/match/${id}/`,
            },
            9000
          );
          return { id, rec: parseMatchAjax(id, aj, null, null, known) };
        })
      );
      settled.push(...part);
    }

    const nowMs = Date.now();
    games.push(...keptYesterday);
    for (const r of settled) {
      if (r.status !== 'fulfilled' || !r.value?.rec) continue;
      okCount += 1;
      const { id, rec: g } = r.value;
      const offKey = `${g.date || ''}|${g.home}|${g.away}`;
      const inOfficial = officialSet.has(offKey);
      liveCache.idMeta.set(String(id), { date: g.date || '', finished: g.finished, offKey, checkedAt: nowMs });
      // Include live games, today's started/finished games, and yesterday's games ONLY if not yet in official matches.json
      const isToday = g.date === today;
      const isYesterday = g.date === yesterday;
      if (g.live || (isToday && (g.finished || g.started)) || (isYesterday && !inOfficial && (g.finished || g.started))) {
        if (schedTimeMap.has(`${g.home}|${g.away}`) && !g.time) {
          g.time = schedTimeMap.get(`${g.home}|${g.away}`);
        }
        if (!games.some((x) => String(x.id) === String(g.id))) games.push(g);
      } else if (isToday && !g.started && g.time) {
        const startTs = Date.parse(`${g.date}T${g.time}:00+03:00`);
        if (!Number.isNaN(startTs) && nowMs >= startTs && nowMs <= startTs + 4 * 3600 * 1000) {
          g.live = true;
          g.started = true;
          g.nodata = true;
          g.status = 'Ожидание данных';
          games.push(g);
        }
      }
    }

    // Complete transient failure on per-match calls: keep last good cache (or trigger GitHub fallback if empty)
    if (okCount === 0 && idsToFetch.length > 0) {
      if (liveCache.payload.games.length > 0) {
        liveCache.payload = { ...liveCache.payload, source: 'sportmail-stale' };
        liveCache.fetchedAt = Date.now() - 25_000;
        return liveCache.payload;
      }
      throw new Error('sportmail returned 0 matches');
    }
    // Preserve any previously live game from today if its individual AJAX call timed out/failed
    for (const prevG of liveCache.payload.games) {
      if (prevG.live && prevG.date === today && !games.some((x) => String(x.id) === String(prevG.id))) {
        games.push(prevG);
      }
    }
  } catch (err) {
    console.warn('[live] sportmail fetch failed:', err?.message || err);
    if (liveCache.payload.games.length > 0) {
      liveCache.payload = { ...liveCache.payload, source: 'sportmail-stale' };
      liveCache.fetchedAt = Date.now();
      return liveCache.payload;
    }
    source = 'github-fallback';
    try {
      const gh = await fetchJsonWithTimeout(`${GH_LIVE_URL}?t=${Date.now()}`, {}, 6000);
      if (Array.isArray(gh?.games) && gh.games.length) {
        games.push(...gh.games);
      }
    } catch (ghErr) {
      console.warn('[live] GitHub fallback failed:', ghErr?.message || ghErr);
    }
  }

  try {
    await enrichGamesWithKhlPdfStats(games, known);
  } catch (err) {
    console.warn('[live] khl PDF stats failed:', err?.message || err);
  }

  // Preserve previously fetched stats if a transient refresh returned a record without them
  const prevById = new Map(liveCache.payload.games.map((pg) => [String(pg.id), pg]));
  for (const g of games) {
    const prevG = prevById.get(String(g.id));
    if (prevG && prevG.date === g.date) {
      mergeStatKeys(g, prevG);
      if ((!g.events || !g.events.length) && prevG.events?.length) g.events = prevG.events;
      if ((!g.stats || !g.stats.length) && prevG.stats?.length) g.stats = prevG.stats;
    }
  }

  // Track exact changed timestamp per match & prune entries older than 7 days
  const updatedIso = new Date().toISOString();
  const pruneCutoff = Date.now() - 7 * 86400 * 1000;
  for (const [k, v] of liveCache.changedMap.entries()) {
    const ts = Date.parse(v.at);
    if (!Number.isNaN(ts) && ts < pruneCutoff) liveCache.changedMap.delete(k);
  }
  for (const g of games) {
    const key = `${g.date}|${g.home}|${g.away}`;
    const sig = JSON.stringify({
      score: g.score,
      status: g.status,
      live: g.live,
      finished: g.finished,
      periods: g.periods,
      eventsLen: g.events?.length || 0,
      sog: g.sog,
      fo: g.fo,
      pen: g.pen,
      pim: g.pim,
      blk: g.blk,
      hit: g.hit,
      pp_goals: g.pp_goals,
      pp_opps: g.pp_opps,
      stats: g.stats,
    });
    const prev = liveCache.changedMap.get(key);
    if (!prev || prev.sig !== sig) {
      liveCache.changedMap.set(key, { sig, at: updatedIso });
    }
    g.changed = liveCache.changedMap.get(key).at;
  }

  games.sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1;
    return String(a.time || '').localeCompare(String(b.time || '')) || String(a.id).localeCompare(String(b.id));
  });

  liveCache.payload = {
    updated: updatedIso,
    source,
    games,
  };
  liveCache.fetchedAt = Date.now();
  return liveCache.payload;
}

async function getLivePayload(force = false) {
  const hasLive = liveCache.payload.games.some((g) => g.live);
  const ttl = hasLive ? 10_000 : 30_000;
  const age = Date.now() - liveCache.fetchedAt;
  if (!force && liveCache.fetchedAt && age < ttl) {
    return liveCache.payload;
  }
  if (!liveCache.inFlight) {
    liveCache.inFlight = refreshLiveCache().finally(() => {
      liveCache.inFlight = null;
    });
  }
  // Stale-while-revalidate: serve warm cache immediately while refreshing in background
  if (!force && liveCache.fetchedAt > 0) {
    return liveCache.payload;
  }
  return liveCache.inFlight;
}

const app = express();
app.disable('x-powered-by');

const GZIP_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};
const gzipFileCache = new Map();

function sendJsonFast(req, res, payload, statusCode = 200) {
  const raw = Buffer.from(JSON.stringify(payload));
  res.status(statusCode).setHeader('Content-Type', 'application/json; charset=utf-8');
  if (raw.length >= 1024 && /\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', gz.length);
    return res.end(gz);
  }
  res.setHeader('Content-Length', raw.length);
  return res.end(raw);
}

function trySendGzippedStatic(req, res, filePath, cacheControl) {
  const ext = path.extname(filePath).toLowerCase();
  const ctype = GZIP_EXT[ext];
  if (!ctype || !/\bgzip\b/i.test(req.headers['accept-encoding'] || '')) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 1024) return false;
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (cacheControl) res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', etag);
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return true;
    }
    let cached = gzipFileCache.get(filePath);
    if (!cached || cached.mtimeMs !== st.mtimeMs) {
      const gz = zlib.gzipSync(fs.readFileSync(filePath), { level: 6 });
      cached = { mtimeMs: st.mtimeMs, buf: gz };
      gzipFileCache.set(filePath, cached);
    }
    res.setHeader('Content-Type', ctype);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', cached.buf.length);
    if (req.method === 'HEAD') res.end();
    else res.end(cached.buf);
    return true;
  } catch {
    return false;
  }
}

app.get('/api/live', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const force = req.query.force === '1';
    const payload = await getLivePayload(force);
    return sendJsonFast(req, res, payload, 200);
  } catch (err) {
    return sendJsonFast(
      req,
      res,
      {
        updated: liveCache.payload.updated,
        source: 'error',
        games: liveCache.payload.games,
        error: err?.message || 'Live update failed',
      },
      502
    );
  }
});

app.get('/data/live.json', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const liveFile = path.join(SITE_DIR, 'data', 'live.json');
  if (fs.existsSync(liveFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
      if (Array.isArray(data?.games) && data.games.length) {
        return sendJsonFast(req, res, data, 200);
      }
    } catch {
      // fall through to real-time live proxy
    }
  }
  try {
    return sendJsonFast(req, res, await getLivePayload(false), 200);
  } catch {
    return sendJsonFast(req, res, { games: [], updated: null }, 200);
  }
});

// Serve gzipped HTML/JSON/CSS/JS/SVG from memory cache with smart Cache-Control
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const safePath = path.normalize(req.path).replace(/^(\.\.(\/|\\|$))+/, '');
  const rel = safePath === '/' ? 'index.html' : safePath.replace(/^\/+/, '');
  if (rel === 'data/live.json') return next();
  const full = path.join(SITE_DIR, rel);
  const relCheck = path.relative(SITE_DIR, full);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return next();
  const cc =
    rel === 'index.html'
      ? 'no-cache'
      : rel.startsWith('data/')
        ? 'public, max-age=60, stale-while-revalidate=300'
        : rel.startsWith('img/') || rel.startsWith('logos/')
          ? 'public, max-age=604800'
          : 'public, max-age=3600';
  if (trySendGzippedStatic(req, res, full, cc)) return;
  next();
});

app.use(
  express.static(SITE_DIR, {
    index: 'index.html',
    extensions: ['html'],
    setHeaders(res, filePath) {
      const rel = path.relative(SITE_DIR, filePath).replace(/\\/g, '/');
      if (rel === 'index.html') res.setHeader('Cache-Control', 'no-cache');
      else if (rel.startsWith('img/') || rel.startsWith('logos/')) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      } else if (rel.startsWith('data/')) {
        res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      }
    },
  })
);

app.use((req, res) => {
  if (req.path.includes('.')) {
    return res.status(404).end();
  }
  const indexPath = path.join(SITE_DIR, 'index.html');
  if (trySendGzippedStatic(req, res, indexPath, 'no-cache')) return;
  return res.sendFile(indexPath);
});

process.on('unhandledRejection', (err) => {
  console.warn('[server] unhandledRejection:', err?.message || err);
});

app.listen(PORT, HOST, () => {
  console.log(`KHL Stats server running at http://${HOST}:${PORT}`);
  // Warm live cache right away so the first client gets instant live scores
  getLivePayload(true).catch(() => {});
});
