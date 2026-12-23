import type pg from 'pg';

type Day = {
  date: string; client: string; calls: number; searches: number; opened: number;
  misses: number; fallback: number; injections: number;
};

// Only fixed labels and counts leave the query. Opening a hit measures follow-through, not answer quality.
const daily = `
WITH apps(raw, name) AS (VALUES
  ('claude-code','Claude Code'), ('codex-mcp-client','Codex'), ('codex','Codex'),
  ('gemini-cli-mcp-client','Gemini CLI'), ('gemini','Gemini CLI'), ('antigravity-client','Antigravity')
), bounds AS (
  SELECT (now() AT TIME ZONE 'Asia/Bangkok')::date AS today
), calendar AS (
  SELECT today - i AS day, name FROM bounds, generate_series(0,29) i, (SELECT DISTINCT name FROM apps) a
), events AS (
  SELECT a.id, a.client, name, a.ts, a.session, a.kind, a.rank, a.chunk_id, a.semantic
  FROM access_log a JOIN apps ON raw = a.client, bounds
  WHERE a.ts BETWEEN ((today - 29)::timestamp AT TIME ZONE 'Asia/Bangkok') AND now()
), latest AS (
  SELECT DISTINCT ON (g.id) s.client, s.session, s.ts
  FROM events g JOIN events s ON g.client = s.client AND g.session = s.session AND g.chunk_id = s.chunk_id
  WHERE g.kind = 'get' AND s.kind = 'search' AND s.ts BETWEEN g.ts - interval '10 minutes' AND g.ts
    AND (s.ts,s.id) < (g.ts,g.id)
  ORDER BY g.id, s.ts DESC, s.id DESC
), calls AS (
  SELECT (e.ts AT TIME ZONE 'Asia/Bangkok')::date AS day, name, count(*)::int AS calls,
    count(*) FILTER (WHERE kind = 'search')::int AS searches,
    count(*) FILTER (WHERE kind = 'search' AND l.ts IS NOT NULL)::int AS opened,
    count(*) FILTER (WHERE kind = 'search' AND chunk_id IS NULL)::int AS misses,
    count(*) FILTER (WHERE kind = 'search' AND semantic IS FALSE)::int AS fallback,
    bool_or(e.ts >= now() - interval '24 hours') AS recent
  FROM events e LEFT JOIN (SELECT DISTINCT client,session,ts FROM latest) l USING (client,session,ts)
  WHERE rank = 1 GROUP BY 1,2
), hooks AS (
  SELECT (ts AT TIME ZONE 'Asia/Bangkok')::date AS day, name, count(*)::int AS injections
  FROM injections JOIN apps ON raw = client, bounds
  WHERE ts BETWEEN ((today - 29)::timestamp AT TIME ZONE 'Asia/Bangkok') AND now() GROUP BY 1,2
), active AS (
  SELECT name FROM injections JOIN apps ON raw = client
  WHERE ts BETWEEN now() - interval '24 hours' AND now()
  GROUP BY name HAVING count(DISTINCT nullif(session,'')) >= 3
)
SELECT to_char(day,'YYYY-MM-DD') AS date, name AS client, coalesce(calls.calls,0) AS calls,
  coalesce(searches,0) AS searches, coalesce(opened,0) AS opened, coalesce(misses,0) AS misses,
  coalesce(fallback,0) AS fallback, coalesce(injections,0) AS injections,
  day = today AND name IN (SELECT name FROM active) AND NOT bool_or(coalesce(recent,false)) OVER (PARTITION BY name) AS silent
FROM calendar LEFT JOIN calls USING (day,name) LEFT JOIN hooks USING (day,name), bounds
ORDER BY day DESC,name`;

export async function usage(db: pg.Pool) {
  const { rows } = await db.query<Day & { silent: boolean }>(daily);
  const alerts: string[] = [];
  const days = rows.map(({ silent, ...day }) => {
    if (silent) alerts.push(day.client + ' ได้รับบริบทอย่างน้อย 3 แชต แต่ไม่พบการเรียก MCP ใน 24 ชั่วโมงที่ผ่านมา');
    return day;
  });
  return { days, alerts };
}
