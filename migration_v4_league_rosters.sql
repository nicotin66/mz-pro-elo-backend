-- =====================================================================
-- V4: GERÇEK LİG KADROLARI (MZ lig sayfasından birebir)
-- ---------------------------------------------------------------------
-- Takımların lig bilgisini artık maç geçmişinden TAHMİN ETMİYORUZ.
-- src/syncLeagueRosters.js her ülkenin lig piramidini resmi
-- xml/team_league.php'den okur ve buraya yazar. "En Zorlu Ligler"
-- doğrudan bu kadroları kullanır (12 takım = 12 takım).
-- =====================================================================

CREATE TABLE IF NOT EXISTS mz_league_rosters (
    league_id   integer PRIMARY KEY,
    country     text NOT NULL,
    tier        integer NOT NULL,          -- 0 = Üst Lig, 1 = div1, 2 = div2 ...
    name        text NOT NULL,             -- "Campeonato Brasileiro", "div1.2" ...
    tids        bigint[] NOT NULL DEFAULT '{}',
    team_names  jsonb NOT NULL DEFAULT '{}'::jsonb, -- { "tid": "Takım adı" }
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mz_league_rosters_country_idx ON mz_league_rosters (country);
CREATE INDEX IF NOT EXISTS mz_league_rosters_tids_idx ON mz_league_rosters USING gin (tids);

ALTER TABLE mz_league_rosters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public read mz_league_rosters" ON mz_league_rosters;
CREATE POLICY "Public read mz_league_rosters" ON mz_league_rosters FOR SELECT USING (true);
GRANT SELECT ON mz_league_rosters TO anon, authenticated;

-- Kadrolardaki güncel lig adını mz_teams.league_senior'a da yansıt
-- (ana sayfadaki lig/division filtresi de doğru çalışsın).
CREATE OR REPLACE FUNCTION apply_league_rosters()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    n integer;
BEGIN
    WITH m AS (
        SELECT DISTINCT ON (u.tid) u.tid, r.name
        FROM mz_league_rosters r
        CROSS JOIN LATERAL unnest(r.tids) AS u(tid)
        ORDER BY u.tid, r.updated_at DESC
    )
    UPDATE mz_teams t
       SET league_senior = m.name
      FROM m
     WHERE t.tid = m.tid
       AND t.league_senior IS DISTINCT FROM m.name;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$$;
REVOKE ALL ON FUNCTION apply_league_rosters() FROM anon, authenticated;

-- En zorlu ulusal ligler: kadro = MZ lig sayfası, ELO = alex66 Pro-ELO
-- (Pro-ELO yoksa Statsxente değeri yedek olarak kullanılır).
CREATE OR REPLACE FUNCTION get_tough_national_leagues(
    p_country text DEFAULT NULL,
    p_limit integer DEFAULT 100,
    p_min_rated integer DEFAULT 6
)
RETURNS TABLE (
    league_id integer,
    country text,
    tier integer,
    name text,
    team_count integer,
    rated_count integer,
    avg_elo numeric,
    max_elo numeric,
    min_elo numeric,
    teams jsonb,
    updated_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    WITH x AS (
        SELECT r.league_id, r.country, r.tier, r.name, r.updated_at,
               cardinality(r.tids) AS team_count,
               u.tid,
               COALESCE(NULLIF(t.name, ''), r.team_names ->> u.tid::text, '') AS tname,
               COALESCE(t.ind_senior_elo, t.snap_senior) AS elo
        FROM mz_league_rosters r
        CROSS JOIN LATERAL unnest(r.tids) AS u(tid)
        LEFT JOIN mz_teams t ON t.tid = u.tid
        WHERE p_country IS NULL OR p_country = '' OR r.country = p_country
    ), g AS (
        SELECT league_id, country, tier, name, updated_at, team_count,
               count(elo)::int AS rated_count,
               avg(elo) AS avg_elo,
               max(elo) AS max_elo,
               min(elo) AS min_elo,
               jsonb_agg(jsonb_build_object('tid', tid, 'name', tname, 'elo', elo)
                         ORDER BY elo DESC NULLS LAST) AS teams
        FROM x
        GROUP BY league_id, country, tier, name, updated_at, team_count
    )
    SELECT league_id, country, tier, name, team_count, rated_count,
           round(avg_elo, 1), round(max_elo, 1), round(min_elo, 1), teams, updated_at
    FROM g
    WHERE rated_count >= LEAST(p_min_rated, team_count)
    ORDER BY avg_elo DESC NULLS LAST
    LIMIT GREATEST(1, LEAST(p_limit, 500));
$$;
GRANT EXECUTE ON FUNCTION get_tough_national_leagues(text, integer, integer) TO anon, authenticated;
