// =====================================================================
// TÜM 100 ÜLKE LİG KEŞFİ & EKSİK AKTİF TAKIM ÇAPALAMA
// ---------------------------------------------------------------------
// ManagerZone'daki 100 ülkenin tamamının lig piramitlerini
// (Üst Lig + Div 1..Div 4) doğrudan resmi MZ XML'inden tarar.
// 1) Mevcut takımların eksik ülke kodlarını doldurur.
// 2) Veritabanında henüz olmayan aktif takımları Statsxente'den
//    çapalayarak hem Hibrit hem Bağımsız (18.11) havuzuna ekler.
// =====================================================================

const { parseVal } = require('./proEloCore');
const { fetchAllTeamsBasic, upsertTeams, fetchMeta, upsertMeta } = require('./supabaseClient');

const { COUNTRIES } = require('./countries');

const LEAGUE_CONCURRENCY = parseInt(process.env.LEAGUE_CONCURRENCY || '4', 10);
const STATS_CONCURRENCY = parseInt(process.env.STATS_CONCURRENCY || '10', 10);
const REQUEST_DELAY_MS = parseInt(process.env.REQUEST_DELAY_MS || '200', 10);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchLeagueTeams(leagueId, retries = 2) {
    const url = `https://www.managerzone.com/xml/team_league.php?sport_id=1&league_id=${leagueId}`;
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(url, {
                headers: {
                    'User-Agent': 'MZ-Pro-ELO-Tracker/2.0 (+https://nicotin66.github.io/mz-pro-elo-backend/)'
                }
            });
            if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
                await sleep(3000 * (i + 1));
                continue;
            }
            if (!res.ok) continue;
            const xml = await res.text();
            if (!xml.includes('<Team ')) return [];
            const teams = [];
            const re = /<Team\b([^>]*)\/?>/gi;
            let m;
            while ((m = re.exec(xml)) !== null) {
                const a = m[1];
                const idM = /teamId="(\d+)"/i.exec(a);
                const nameM = /teamName="([^"]*)"/i.exec(a);
                if (idM) {
                    teams.push({
                        tid: parseInt(idM[1], 10),
                        name: nameM ? nameM[1] : ''
                    });
                }
            }
            return teams;
        } catch (_) {}
        await sleep(500 * (i + 1));
    }
    return [];
}

async function fetchStatsChunk(tids, retries = 2) {
    const q = tids.map((id, idx) => `&idEquipo${idx}=${id}`).join('');
    const url = `https://statsxente.com/MZ1/Functions/tamper_elo_values.php?sport=soccer${q}`;
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(url);
            if (res.ok) {
                const data = await res.json();
                return (data && data.teams) ? data.teams : (data || {});
            }
        } catch (_) {}
        await sleep(700 * (i + 1));
    }
    return {};
}

async function main() {
    const started = Date.now();
    const tasks = [];
    for (let i = 0; i < COUNTRIES.length; i++) {
        const c = COUNTRIES[i];
        const nextTop = (i + 1 < COUNTRIES.length) ? COUNTRIES[i + 1].topId : (c.topId + 13);
        const gap = Math.max(1, nextTop - c.topId);
        const depth = Math.min(gap, c.major ? 121 : 40);
        for (let off = 0; off < depth; off++) {
            tasks.push({
                leagueId: c.topId + off,
                cc: c.cc,
                isHighTier: off < 13 // Üst Lig + Div 1 + Div 2
            });
        }
    }

    console.log(`[1/4] 100 ülkeden toplam ${tasks.length} lig taranıyor (${LEAGUE_CONCURRENCY} paralel)...`);
    const found = new Map(); // tid -> { tid, name, cc, isHighTier }
    let idx = 0, done = 0;

    async function leagueWorker() {
        while (idx < tasks.length) {
            const task = tasks[idx++];
            const teams = await fetchLeagueTeams(task.leagueId);
            if (REQUEST_DELAY_MS > 0) await sleep(REQUEST_DELAY_MS);
            for (const t of teams) {
                if (!found.has(t.tid)) {
                    found.set(t.tid, { tid: t.tid, name: t.name, cc: task.cc, isHighTier: task.isHighTier });
                } else if (task.isHighTier) {
                    found.get(t.tid).isHighTier = true;
                }
            }
            done++;
            if (done % 500 === 0 || done === tasks.length) {
                console.log(`  Ligler: ${done}/${tasks.length} (%${Math.round((done / tasks.length) * 100)}) | Benzersiz takım: ${found.size}`);
            }
        }
    }
    await Promise.all(Array.from({ length: LEAGUE_CONCURRENCY }, () => leagueWorker()));

    console.log(`[2/4] Mevcut veritabanı takımları ile karşılaştırılıyor...`);
    const existingList = await fetchAllTeamsBasic();
    const existingMap = new Map(existingList.map(t => [Number(t.tid), t]));

    const missingTeams = [];
    const countryUpdates = [];
    for (const [tid, info] of found.entries()) {
        const ex = existingMap.get(tid);
        if (!ex) {
            missingTeams.push(info);
        } else if (!ex.country && info.cc) {
            countryUpdates.push({
                tid,
                name: ex.name || info.name || '',
                country: info.cc,
                senior_elo: ex.senior_elo,
                u23_elo: ex.u23_elo,
                u21_elo: ex.u21_elo,
                u18_elo: ex.u18_elo,
                senior_matches: ex.senior_matches || 0,
                last_scanned_at: ex.last_scanned_at
            });
        }
    }
    console.log(`  Veritabanında zaten var: ${found.size - missingTeams.length} | Ülkesi tamamlanacak: ${countryUpdates.length} | Yeni keşfedilen aday: ${missingTeams.length}`);

    // Yeni adayların Statsxente puanlarını toplu kontrol et
    console.log(`[3/4] ${missingTeams.length} yeni adayın Statsxente ELO kayıtları sorgulanıyor...`);
    const chunks = [];
    for (let i = 0; i < missingTeams.length; i += 25) {
        chunks.push(missingTeams.slice(i, i + 25));
    }

    const meta = await fetchMeta().catch(() => ({}));
    const snapIso = meta.snapshot_at_iso || new Date().toISOString();
    const nowIso = new Date().toISOString();
    const newActiveRows = [];
    let cIdx = 0, cDone = 0;

    async function statsWorker() {
        while (cIdx < chunks.length) {
            const chunk = chunks[cIdx++];
            const data = await fetchStatsChunk(chunk.map(t => t.tid));
            for (const t of chunk) {
                const obj = data[t.tid] || data[String(t.tid)] || {};
                const s = {
                    senior: parseVal(obj.SENIOR || obj.senior),
                    u23: parseVal(obj.U23 || obj.u23),
                    u21: parseVal(obj.U21 || obj.u21),
                    u18: parseVal(obj.U18 || obj.u18)
                };
                const hasAnyStats = s.senior !== null || s.u23 !== null || s.u21 !== null || s.u18 !== null;
                if (!hasAnyStats && !t.isHighTier) continue; // Alt lig ölü/bot kulüplerini alma

                newActiveRows.push({
                    tid: t.tid,
                    name: t.name || '',
                    country: t.cc || '',
                    senior_elo: s.senior,
                    u23_elo: s.u23,
                    u21_elo: s.u21,
                    u18_elo: s.u18,
                    senior_matches: 0,
                    last_scanned_at: null,
                    snap_senior: s.senior,
                    snap_u23: s.u23,
                    snap_u21: s.u21,
                    snap_u18: s.u18,
                    snap_at: snapIso,
                    ind_senior_elo: s.senior,
                    ind_u23_elo: s.u23,
                    ind_u21_elo: s.u21,
                    ind_u18_elo: s.u18,
                    ind_matches: 0,
                    updated_at: nowIso
                });
            }
            cDone++;
            if (cDone % 200 === 0 || cDone === chunks.length) {
                console.log(`  Statsxente: ${cDone}/${chunks.length} paket | Aktif yeni takım: ${newActiveRows.length}`);
            }
        }
    }
    await Promise.all(Array.from({ length: STATS_CONCURRENCY }, () => statsWorker()));

    console.log(`[4/4] Supabase'e yazılıyor: ${newActiveRows.length} yeni aktif takım + ${countryUpdates.length} ülke güncellemesi...`);
    if (countryUpdates.length > 0) await upsertTeams(countryUpdates);
    if (newActiveRows.length > 0) await upsertTeams(newActiveRows);

    await upsertMeta({
        all_countries_discovered_at: nowIso,
        all_countries_added: String(newActiveRows.length)
    }).catch(() => {});

    const sec = Math.round((Date.now() - started) / 1000);
    console.log(`✅ 100 ÜLKE TARAMASI BİTTİ! Toplam lig: ${tasks.length} | Yeni aktif takım: ${newActiveRows.length} | Ülke düzeltme: ${countryUpdates.length} | Süre: ${sec} sn`);
}

main().catch(err => {
    console.error('DISCOVER HATASI:', err);
    process.exit(1);
});
