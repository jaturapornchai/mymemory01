import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { usage } from '../src/usage.ts';
import { connect, ROOT } from '../src/db.ts';

test('Thai daily MCP usage separates injections, credits the latest matching search once and exposes counts only', async () => {
  const schema = 'uat_usage_' + process.pid;
  process.env.MEMHUB_PG_SCHEMA = schema;
  const db = connect('rw');
  let created = false;
  try {
    await db.query('CREATE SCHEMA ' + schema);
    created = true;
    assert.equal((await db.query('SELECT current_schema() s')).rows[0].s, schema);
    await db.query(readFileSync(join(ROOT, 'sql', 'schema.sql'), 'utf8'));
    const initial = await usage(db);
    assert.equal(initial.days.length, 120);
    assert.ok(initial.days.every(x => !x.calls && !x.injections));
    assert.deepEqual(initial.alerts, []);

    await db.query(`INSERT INTO injections (client,session,ids,chars)
      SELECT 'gemini', s, '{}', 0 FROM unnest(ARRAY['a','b','b']) s`);
    assert.deepEqual((await usage(db)).alerts, []);
    await db.query("INSERT INTO injections (client,session,ids,chars) VALUES ('gemini','c','{}',0)");
    const hooked = await usage(db);
    assert.equal(hooked.alerts.length, 1);
    assert.match(hooked.alerts[0], /Gemini CLI/);

    await db.query(`INSERT INTO access_log(ts,client,session,kind,rank,chunk_id,semantic,query)
      SELECT now() - mins * interval '1 minute', app, sess, kind, pos, chunk, sem, 'LOCAL_ONLY'
      FROM (VALUES
        (12,'gemini-cli-mcp-client','x','search',1,'old',true),
        (6,'gemini-cli-mcp-client','x','search',1,'hit',false),
        (5,'gemini-cli-mcp-client','x','search',1,'top',true),
        (5,'gemini-cli-mcp-client','x','search',2,'hit',true),
        (4,'gemini-cli-mcp-client','x','get',1,'hit',null),
        (3,'gemini-cli-mcp-client','x','get',1,'hit',null),
        (1,'gemini-cli-mcp-client','x','get',1,'old',null),
        (1,'gemini-cli-mcp-client','x','search',1,null,true),
        (5,'codex-mcp-client','x','search',1,'hit',true),
        (1,'codex-mcp-client','y','get',1,'hit',null),
        (1,'codex','x','related',1,'hit',null),
        (1,'LOCAL_ONLY','x','get',1,'hit',null),
        (43201,'claude-code','x','get',1,'hit',null)
      ) t(mins,app,sess,kind,pos,chunk,sem)`);
    const result = await usage(db);
    assert.deepEqual(result.alerts, []);
    assert.doesNotMatch(JSON.stringify(result), /LOCAL_ONLY/);
    const totals = (client: string) => result.days.filter(r => r.client === client)
      .reduce(([a,b,c,d,e,f], r) => [a+r.calls,b+r.searches,c+r.opened,d+r.misses,e+r.fallback,f+r.injections], [0,0,0,0,0,0]);
    assert.deepEqual(totals('Gemini CLI'), [7,4,1,1,1,4]);
    assert.deepEqual(totals('Codex'), [3,1,0,0,0,0]);
    assert.deepEqual(totals('Claude Code'), [0,0,0,0,0,0]);
  } finally {
    if (created) await db.query('DROP SCHEMA ' + schema + ' CASCADE');
    await db.end();
  }
});
