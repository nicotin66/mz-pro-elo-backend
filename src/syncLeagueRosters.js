// =====================================================================
// GERÇEK LİG KADROLARI SENKRONU (MZ LİG SAYFASI = TEK DOĞRU KAYNAK)
// ---------------------------------------------------------------------
// Her ülkenin lig piramidini (Üst Lig + div1..div4) resmi
// xml/team_league.php'den okur; hangi takım hangi ligdeyse BİREBİR
// mz_league_rosters tablosuna yazar. Maç geçmişi / fikstür tahmini YOK.
//   league_id = topId + offset
//   offset 0 -> Üst Lig, 1-3 -> div1.x, 4-12 -> div2.x, 13-39 -> div3.x, 40-120 -> div4.x
// Kadroda olup veritabanında olmayan aktif takımlar Statsxente'den çapalanıp eklenir.
// =====================================================================

const { parseVal } = require('./proEloCore');
const { insertMissingTeams, fetchAllTeamsBasic, upsertMeta } = require('./supabaseClient');
const { COUNTRIES } = require('./countries');

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://bggydqalllytcqwxsypj.supabase.co').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SERVICE_KEY || '';
const LEAGUE_CONCURRENCY = parseInt(process.env.LEAGUE_CONCURRENCY || '4', 10);
const REQUEST_DELAY_MS = parseInt(process.env.REQUEST_DELAY_MS || '200', 10);
const MAX_DEPTH = parseInt(process.env.ROSTER_MAX_DEPTH || '121', 10); // 121 = div4 dahil
const ONLY_CC = (process.env.ONLY_CC || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const UA = 'MZ-Pro-ELO-Tracker/2.0 (+https://nicotin66.github.io/mz-pro-elo-backend/)';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Kademe sınırları: 1, 3, 9, 27, 81 lig
const TIER_STARTS = [0, 1, 4, 13, 40, 121, 364];
function tierOf(offset) {
    for (let t = TIER_STARTS.length - 2; t >= 0; t--) {
        if (offset >= TIER_STARTS[t]) return { tier: t, idx: offset - TIER_STARTS[t] + 1 };
    }
    return { tier: 0, idx: 1 };
}

function decodeXml(s) {
    return String(s || '')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
        .replace(/&amp;/g, '&');
}

async function fetchText(url, retries = 3) {
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA } });
            if ([429, 502, 503, 504].includes(res.status)) { await sleep(3000 * (i + 1)); continue; }
            if (res.ok) return await res.text();
        } catch (_) {}
        await sleep(700 * (i + 1));
    }
    return null; // ağ hatası -> bu ligi atla (eski kayıt korunur)
}

async function fetchLeagueTeams(leagueId) {
    const xml = await fetchText(`https://www.managerzone.com/xml/team_league.php?sport_id=1&league_id=${leagueId}`);
    if (xml === null) return null;
    const teams = [];
    const re = /<Team\b([^>]*)\/?>/gi;
    let m;
    while ((m = re.exec(xml)) !== null) {
        const idM = /teamId="(\d+)"/i.exec(m[1]);
        const nameM = /teamName="([^"]*)"/i.exec(m[1]);
        if (idM) teams.push({ tid: parseInt(idM[1], 10), name: decodeXml(nameM ? nameM[1] : '') });
    }
    return teams;
}

// Üst ligin gerçek adını (Süper Lig, Campeonato Brasileiro...) takımın maç listesinden al
async function fetchTopLeagueName(leagueId, tids) {
    for (const tid of tids.slice(0, 3)) {
        for (const status of [2, 1]) {
            const xml = await fetchText(`https://www.managerzone.com/xml/team_matchlist.php?sport_id=1&team_id=${tid}&match_status=${status}&limit=60`);
            if (!xml) continue;
            const re = new RegExp(`type="league"\\s+typeName="([^"]*)"\\s+typeId="${leagueId}"`, 'i');
            const m = re.exec(xml);
            if (m && m[1]) return decodeXml(m[1]);
        }
    }
    return null;
}

async function fetchStatsChunk(tids, retries = 2) {
    const q = tids.map((id, idx) => `&idEquipo${idx}=${id}`).join('');
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(`https://statsxente.com/MZ1/Functions/tamper_elo_values.php?sport=soccer${q}`);
            if (res.ok) {
                const data = await res.json();
                return (data && data.teams) ? data.teams : (data || {});
            }
        } catch (_) {}
        await sleep(700 * (i + 1));
    }
    return {};
}

async function supa(path, opts = {}) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        ...opts,
        headers: {
            apikey: KEY,
            Authorization: `Bearer ${KEY}`,
            'Content-Type': 'application/json',
            ...(opts.headers || {})
        }
    });
    if (!res.ok) throw new Error(`Supabase ${path} (${res.status}): ${await res.text()}`);
    return res;
}

async function upsertRosters(rows) {
    for (let i = 0; i < rows.length; i += 500) {
        await supa('mz_league_rosters?on_conflict=league_id', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(rows.slice(i, i + 500))
        });
    }
}

async function main() {
    if (!KEY) throw new Error('SUPABASE_SERVICE_KEY tanımlı değil');
    const started = Date.now();
    const tasks = [];
    for (let i = 0; i < COUNTRIES.length; i++) {
        const c = COUNTRIES[i];
        if (ONLY_CC.length && !ONLY_CC.includes(c.cc)) continue;
        const nextTop = (i + 1 < COUNTRIES.length) ? COUNTRIES[i + 1].topId : (c.topId + 13);
        const depth = Math.min(Math.max(1, nextTop - c.topId), MAX_DEPTH);
        for (let off = 0; off < depth; off++) {
            tasks.push({ leagueId: c.topId + off, cc: c.cc, offset: off });
        }
    }
    console.log(`[1/3] ${tasks.length} lig sayfası okunuyor (${LEAGUE_CONCURRENCY} paralel)...`);

    const rosters = [];
    let idx = 0, done = 0, failed = 0;
    async function worker() {
        while (idx < tasks.length) {
            const task = tasks[idx++];
            const teams = await fetchLeagueTeams(task.leagueId);
            if (REQUEST_DELAY_MS > 0) await sleep(REQUEST_DELAY_MS);
            done++;
            if (teams === null) { failed++; continue; }
            if (teams.length > 0) {
                const { tier, idx: n } = tierOf(task.offset);
                let name = tier === 0 ? null : `div${tier}.${n}`;
                if (tier === 0) name = (await fetchTopLeagueName(task.leagueId, teams.map(t => t.tid))) || 'Üst Lig';
                const teamNames = {};
                teams.forEach(t => { teamNames[t.tid] = t.name; });
                rosters.push({
                    league_id: task.leagueId,
                    country: task.cc,
                    tier,
                    name,
                    tids: teams.map(t => t.tid),
                    team_names: teamNames,
                    updated_at: new Date().toISOString()
                });
            }
            if (done % 500 === 0 || done === tasks.length) {
                console.log(`  ${done}/${tasks.length} | dolu lig: ${rosters.length} | hata: ${failed}`);
            }
        }
    }
    await Promise.all(Array.from({ length: LEAGUE_CONCURRENCY }, () => worker()));

    console.log(`[2/3] ${rosters.length} lig kadrosu Supabase'e yazılıyor...`);
    await upsertRosters(rosters);
    const applyRes = await supa('rpc/apply_league_rosters', { method: 'POST', body: '{}' });
    console.log(`  mz_teams.league_senior güncellenen takım: ${await applyRes.text()}`);

    // Kadroda olup veritabanında hiç olmayan takımları Statsxente'den çapalayıp ekle
    const existing = new Set((await fetchAllTeamsBasic()).map(t => Number(t.tid)));
    const missing = [];
    for (const r of rosters) {
        for (const tid of r.tids) {
            if (!existing.has(tid)) missing.push({ tid, name: r.team_names[tid] || '', cc: r.country });
        }
    }
    console.log(`[3/3] Veritabanında olmayan ${missing.length} kadro takımı Statsxente'den sorgulanıyor...`);
    const nowIso = new Date().toISOString();
    const newRows = [];
    for (let i = 0; i < missing.length; i += 25) {
        const chunk = missing.slice(i, i + 25);
        const data = await fetchStatsChunk(chunk.map(t => t.tid));
        for (const t of chunk) {
            const o = data[t.tid] || data[String(t.tid)] || {};
            const s = {
                senior: parseVal(o.SENIOR || o.senior),
                u23: parseVal(o.U23 || o.u23),
                u21: parseVal(o.U21 || o.u21),
                u18: parseVal(o.U18 || o.u18)
            };
            if (s.senior === null && s.u23 === null && s.u21 === null && s.u18 === null) continue; // bot/ölü
            newRows.push({
                tid: t.tid, name: t.name, country: t.cc,
                senior_elo: s.senior, u23_elo: s.u23, u21_elo: s.u21, u18_elo: s.u18,
                senior_matches: 0, last_scanned_at: null,
                snap_senior: s.senior, snap_u23: s.u23, snap_u21: s.u21, snap_u18: s.u18, snap_at: nowIso,
                ind_senior_elo: s.senior, ind_u23_elo: s.u23, ind_u21_elo: s.u21, ind_u18_elo: s.u18,
                ind_matches: 0, updated_at: nowIso
            });
        }
    }
    if (newRows.length) {
        await insertMissingTeams(newRows);
        await supa('rpc/apply_league_rosters', { method: 'POST', body: '{}' });
    }

    await upsertMeta({ league_rosters_synced_at: nowIso, league_rosters_count: String(rosters.length) }).catch(() => {});
    console.log(`✅ LİG KADROLARI GÜNCEL! Lig: ${rosters.length} | Yeni takım: ${newRows.length} | Hata: ${failed} | Süre: ${Math.round((Date.now() - started) / 1000)} sn`);
}

main().catch(err => {
    console.error('ROSTER SYNC HATASI:', err);
    process.exit(1);
});
