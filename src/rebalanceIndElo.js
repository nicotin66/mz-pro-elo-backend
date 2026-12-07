// =====================================================================
// PRO-ELO TEK SEFERLİK DENGELEME (REBALANCE) BETİĞİ
// ---------------------------------------------------------------------
// Mevcut mz_ind_matches kayıtlarını snap_* çapasından başlayarak
// yeni dengeli formülle (özel kupa korumasız, resmi eleme 0.80x,
// K/gol yumuşatılmış, 1850+ fren) yeniden hesaplar ve mz_teams'e yazar.
// =====================================================================

const fs = require('fs');
const path = require('path');

try {
    const envPath = path.resolve(__dirname, '../.env');
    if (fs.existsSync(envPath)) {
        fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
            const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
            if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim();
        });
    }
} catch (_) { }

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://bggydqalllytcqwxsypj.supabase.co').replace(/\/+$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SERVICE_KEY || '';
if (!SERVICE_KEY) {
    console.error('SUPABASE_SERVICE_KEY tanımlı değil.');
    process.exit(1);
}

const headers = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    'Content-Type': 'application/json'
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchJson(url, opts = {}, retries = 3) {
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(url, opts);
            if (res.ok) return await res.json();
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
                throw new Error(`HTTP ${res.status}: ${await res.text()}`);
            }
        } catch (err) {
            if (i === retries) throw err;
        }
        await sleep(600 * (i + 1));
    }
}

function softBrake1850(elo) {
    if (elo <= 1850) return 1.0;
    return 1.0 / (1.0 + ((elo - 1850) / 300.0));
}

async function fetchAllTeams() {
    const out = [];
    const pageSize = 1000;
    let offset = 0;
    while (true) {
        const rows = await fetchJson(
            `${SUPABASE_URL}/rest/v1/mz_teams?ind_matches=gt.0&select=tid,name,senior_elo,snap_senior,snap_u23,snap_u21,snap_u18,ind_senior_elo,ind_u23_elo,ind_u21_elo,ind_u18_elo&order=tid.asc&limit=${pageSize}&offset=${offset}`,
            { headers }
        );
        if (!Array.isArray(rows) || rows.length === 0) break;
        out.push(...rows);
        if (rows.length < pageSize) break;
        offset += pageSize;
    }
    return out;
}

async function fetchAllIndMatches() {
    const countRes = await fetch(`${SUPABASE_URL}/rest/v1/mz_ind_matches?select=mid&limit=1`, {
        headers: { ...headers, Prefer: 'count=exact' }
    });
    const range = countRes.headers.get('content-range') || '0-0/0';
    const total = parseInt(range.split('/')[1] || '0', 10);
    console.log(`[1/4] Toplam ${total} bağımsız maç çekiliyor...`);

    const pageSize = 1000;
    const totalPages = Math.ceil(total / pageSize);
    const all = new Array(total);
    let nextPage = 0;
    const CONCURRENCY = 10;

    async function worker() {
        while (nextPage < totalPages) {
            const p = nextPage++;
            const offset = p * pageSize;
            const rows = await fetchJson(
                `${SUPABASE_URL}/rest/v1/mz_ind_matches?select=mid,played_at,category,home_tid,away_tid,home_delta,away_delta&order=mid.asc&limit=${pageSize}&offset=${offset}`,
                { headers }
            );
            for (let i = 0; i < rows.length; i++) {
                all[offset + i] = rows[i];
            }
            if ((p + 1) % 100 === 0 || p + 1 === totalPages) {
                console.log(`  Sayfa ${p + 1}/${totalPages} indirildi`);
            }
        }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    const compact = all.filter(Boolean);
    compact.sort((a, b) => String(a.played_at).localeCompare(String(b.played_at)) || (Number(a.mid) - Number(b.mid)));
    return compact;
}

async function main() {
    const started = Date.now();
    const teams = await fetchAllTeams();
    console.log(`[0/4] ${teams.length} aktif takım yüklendi.`);

    const teamMap = new Map();
    for (const t of teams) {
        teamMap.set(Number(t.tid), {
            tid: Number(t.tid),
            name: t.name || '',
            senior_elo: t.senior_elo,
            snap_senior: t.snap_senior,
            old_ind_senior: t.ind_senior_elo,
            senior: t.snap_senior != null ? Number(t.snap_senior) : 1200,
            u23: t.snap_u23 != null ? Number(t.snap_u23) : 1000,
            u21: t.snap_u21 != null ? Number(t.snap_u21) : 1000,
            u18: t.snap_u18 != null ? Number(t.snap_u18) : 1000,
            has_senior: t.ind_senior_elo != null,
            has_u23: t.ind_u23_elo != null,
            has_u21: t.ind_u21_elo != null,
            has_u18: t.ind_u18_elo != null
        });
    }

    const matches = await fetchAllIndMatches();
    console.log(`[2/4] ${matches.length} maç kronolojik olarak yeniden hesaplanıyor...`);

    const applySide = (state, cat, myD, oppD, isPrivate, isAsym) => {
        if (!state) return;
        let d = myD;
        if (isAsym && myD <= 0 && oppD > 0) {
            d = -oppD * (isPrivate ? 1.0 : 0.80);
        }
        if (isPrivate) {
            d *= (2 / 6);
        } else {
            d *= 0.85;
        }
        if (d > 0) {
            d *= softBrake1850(state[cat]);
        }
        state[cat] = Math.max(100, Number((state[cat] + d).toFixed(2)));
        state[`has_${cat}`] = true;
    };

    for (const m of matches) {
        const cat = m.category || 'senior';
        if (!['senior', 'u23', 'u21', 'u18'].includes(cat)) continue;
        const hDelta = Number(m.home_delta || 0);
        const aDelta = Number(m.away_delta || 0);
        const isPrivate = Math.max(Math.abs(hDelta), Math.abs(aDelta)) <= 6.01;
        const isAsym = (hDelta + aDelta) > 0.05;

        applySide(teamMap.get(Number(m.home_tid)), cat, hDelta, aDelta, isPrivate, isAsym);
        applySide(teamMap.get(Number(m.away_tid)), cat, aDelta, hDelta, isPrivate, isAsym);
    }

    const nowIso = new Date().toISOString();
    const payload = [];
    for (const s of teamMap.values()) {
        payload.push({
            tid: s.tid,
            ind_senior_elo: s.has_senior ? s.senior : null,
            ind_u23_elo: s.has_u23 ? s.u23 : null,
            ind_u21_elo: s.has_u21 ? s.u21 : null,
            ind_u18_elo: s.has_u18 ? s.u18 : null,
            updated_at: nowIso
        });
    }

    console.log(`[3/4] ${payload.length} takım Supabase'e yazılıyor...`);
    const chunkSize = 300;
    for (let i = 0; i < payload.length; i += chunkSize) {
        const chunk = payload.slice(i, i + chunkSize);
        const res = await fetch(`${SUPABASE_URL}/rest/v1/mz_teams?on_conflict=tid`, {
            method: 'POST',
            headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(chunk)
        });
        if (!res.ok) {
            throw new Error(`Upsert hatası (${res.status}): ${await res.text()}`);
        }
    }

    const top15 = [...teamMap.values()]
        .filter(s => s.has_senior)
        .sort((a, b) => b.senior - a.senior)
        .slice(0, 15);

    console.log('\n[4/4] ✅ YENİ TOP 15 LİDERLİK TABLOSU:');
    top15.forEach((t, idx) => {
        const diffStats = t.senior_elo != null ? (t.senior - Number(t.senior_elo)).toFixed(1) : '—';
        console.log(`${String(idx + 1).padStart(2, ' ')}. ${t.name} (#${t.tid}) | Eski: ${t.old_ind_senior} -> Yeni: ${t.senior.toFixed(1)} | Stats: ${t.senior_elo} (Fark: ${diffStats})`);
    });

    console.log(`\nTamamlandı (${Math.round((Date.now() - started) / 1000)} sn).`);
}

main().catch(err => {
    console.error('REBALANCE HATASI:', err);
    process.exit(1);
});
