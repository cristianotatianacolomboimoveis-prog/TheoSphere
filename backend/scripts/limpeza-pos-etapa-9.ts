import 'dotenv/config';
import { Client } from 'pg';
import { execSync } from 'child_process';

/**
 * Etapa 10: limpeza pós-Etapa 9.
 *
 * 1. Travas fail-closed: vacuum em andamento, UPDATE ativo na BibleVerse e
 *    rodada de ingestao-diaria-embeddings.yml ativa/na fila (gh falhou = aborta).
 * 2. Medição antes: banco, soma dos índices vetoriais, cada índice da
 *    BibleVerse, n_live_tup/n_dead_tup e EXPLAIN de "graca e paz" na NVA.
 * 3. DROP INDEX CONCURRENTLY do índice FTS antigo, só se last_idx_scan for
 *    anterior a 2026-11-18T02:00Z ou nulo (lock_timeout 5s, statement_timeout 10min).
 * 4. VACUUM (ANALYZE, VERBOSE) "BibleVerse" com statement_timeout 10min. Sem FULL.
 * 5. Medição depois (mesmos números) e uma busca de produção sem cache.
 *
 * Uma conexão só, pelo DIRECT_URL (porta 5432, modo sessão).
 * Uso: cd backend && npx ts-node scripts/limpeza-pos-etapa-9.ts
 */

const OLD_INDEX = 'BibleVerse_text_fts_idx';
const NEW_INDEX = 'BibleVerse_text_fts_norm_idx';
const LAST_SCAN_LIMIT = new Date('2026-11-18T02:00:00Z');
const ACTIVE_STATUSES = new Set([
  'in_progress',
  'queued',
  'waiting',
  'requested',
  'pending',
]);
const API_BASE = 'https://theosphere.onrender.com';

function assertNoIngestionRun(): void {
  let runs: Array<{ status: string; databaseId: number; createdAt: string }>;
  try {
    runs = JSON.parse(
      execSync(
        'gh run list --workflow=ingestao-diaria-embeddings.yml --limit 5 --json status,databaseId,createdAt',
        { encoding: 'utf-8' },
      ),
    );
  } catch (err) {
    throw new Error(
      `[FAIL-CLOSED] gh falhou ao listar ingestao-diaria-embeddings.yml: ${(err as Error).message}`,
    );
  }
  const active = runs.find((r) => ACTIVE_STATUSES.has(r.status));
  if (active) {
    throw new Error(
      `[TRAVA] Rodada de ingestão ativa (run ${active.databaseId}, ${active.status}).`,
    );
  }
  console.log(
    `✓ Nenhuma rodada de ingestão ativa (última: ${runs[0]?.databaseId ?? '-'} em ${runs[0]?.createdAt ?? '-'}, ${runs[0]?.status ?? '-'}).`,
  );
}

async function assertDbGuards(client: Client): Promise<void> {
  const vac = await client.query<{ rel: string }>(
    'SELECT relid::regclass::text AS rel FROM pg_stat_progress_vacuum',
  );
  if (vac.rows.length > 0) {
    throw new Error(
      `[TRAVA] Vacuum em andamento: ${vac.rows.map((r) => r.rel).join(', ')}.`,
    );
  }
  console.log('✓ pg_stat_progress_vacuum vazio.');

  const upd = await client.query<{ pid: number }>(`
    SELECT pid FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND state = 'active'
      AND query ILIKE '%UPDATE%"BibleVerse"%'`);
  if (upd.rows.length > 0) {
    throw new Error(
      `[TRAVA] UPDATE ativo na BibleVerse (pid ${upd.rows[0].pid}).`,
    );
  }
  console.log('✓ Nenhum UPDATE ativo na BibleVerse.');
}

async function measure(client: Client, label: string): Promise<void> {
  console.log(`\n--- Medição ${label} ---`);
  const sizes = await client.query<Record<string, string>>(`
    SELECT
      pg_database_size(current_database())::text AS db_bytes,
      pg_size_pretty(pg_database_size(current_database())) AS db,
      (SELECT sum(pg_relation_size(c.oid))::bigint::text FROM pg_class c
         JOIN pg_am a ON a.oid = c.relam WHERE a.amname = 'hnsw') AS vec_bytes,
      pg_size_pretty((SELECT sum(pg_relation_size(c.oid))::bigint FROM pg_class c
         JOIN pg_am a ON a.oid = c.relam WHERE a.amname = 'hnsw')) AS vec,
      pg_size_pretty(pg_relation_size('"BibleVerse"')) AS heap,
      pg_size_pretty(pg_total_relation_size('"BibleVerse"')) AS total`);
  const s = sizes.rows[0];
  console.log(`Banco: ${s.db} (${s.db_bytes} bytes)`);
  console.log(`Soma dos índices vetoriais: ${s.vec} (${s.vec_bytes} bytes)`);
  console.log(`BibleVerse: heap ${s.heap}, total ${s.total}`);

  const idx = await client.query<Record<string, string>>(`
    SELECT indexrelname AS name, pg_relation_size(indexrelid)::text AS bytes,
           pg_size_pretty(pg_relation_size(indexrelid)) AS size,
           idx_scan::text AS scans, coalesce(last_idx_scan::text, 'null') AS last_scan
    FROM pg_stat_user_indexes WHERE relname = 'BibleVerse'
    ORDER BY pg_relation_size(indexrelid) DESC`);
  console.table(idx.rows);

  const tup = await client.query<Record<string, string>>(`
    SELECT n_live_tup::text, n_dead_tup::text,
           coalesce(last_vacuum::text, 'null') AS last_vacuum,
           coalesce(last_autovacuum::text, 'null') AS last_autovacuum,
           coalesce(last_analyze::text, 'null') AS last_analyze
    FROM pg_stat_user_tables WHERE relname = 'BibleVerse'`);
  console.table(tup.rows);

  const plan = await client.query<{ 'QUERY PLAN': string }>(`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT id, "bookId", chapter, verse, text FROM "BibleVerse"
    WHERE translation = 'NVA'
      AND to_tsvector('simple', public.theo_unaccent(text))
          @@ plainto_tsquery('simple', public.theo_unaccent('graca e paz'))`);
  const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
  console.log(text);
  console.log(
    text.includes(NEW_INDEX)
      ? `✓ Plano usa ${NEW_INDEX}.`
      : `⚠️ Plano NÃO usa ${NEW_INDEX}.`,
  );
}

async function dropOldIndex(client: Client): Promise<void> {
  console.log(`\n--- DROP INDEX CONCURRENTLY "${OLD_INDEX}" ---`);
  const r = await client.query<{ last: Date | null }>(
    `SELECT last_idx_scan AS last FROM pg_stat_user_indexes WHERE indexrelname = $1`,
    [OLD_INDEX],
  );
  if (r.rows.length === 0) {
    console.log('Índice antigo já não existe; nada a fazer.');
    return;
  }
  const last = r.rows[0].last;
  console.log(`last_idx_scan = ${last ? last.toISOString() : 'null'}`);
  if (last && last >= LAST_SCAN_LIMIT) {
    throw new Error(
      `[TRAVA] Índice antigo usado depois de ${LAST_SCAN_LIMIT.toISOString()}. Não apagar.`,
    );
  }
  await client.query("SET lock_timeout = '5s'");
  await client.query("SET statement_timeout = '10min'");
  const t0 = Date.now();
  try {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${OLD_INDEX}"`);
    console.log(
      `✓ DROP concluído em ${((Date.now() - t0) / 1000).toFixed(1)} s.`,
    );
  } catch (err) {
    await client.query("SET statement_timeout = '15s'").catch(() => {});
    const inv = await client
      .query(
        `SELECT c.relname, i.indisvalid FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         WHERE i.indrelid = '"BibleVerse"'::regclass AND NOT i.indisvalid`,
      )
      .catch(() => ({ rows: ['(consulta falhou)'] }));
    console.error('❌ DROP falhou. Índices inválidos em pg_index:', inv.rows);
    throw err;
  } finally {
    await client.query('RESET lock_timeout').catch(() => {});
    await client.query("SET statement_timeout = '15s'").catch(() => {});
  }
}

async function vacuum(client: Client): Promise<void> {
  console.log('\n--- VACUUM (ANALYZE, VERBOSE) "BibleVerse" ---');
  const onNotice = (n: { message?: string }) =>
    console.log(`[notice] ${n.message ?? ''}`);
  client.on('notice', onNotice);
  await client.query("SET statement_timeout = '10min'");
  const t0 = Date.now();
  try {
    await client.query('VACUUM (ANALYZE, VERBOSE) "BibleVerse"');
    console.log(
      `✓ VACUUM concluído em ${((Date.now() - t0) / 1000).toFixed(1)} s.`,
    );
  } finally {
    client.off('notice', onNotice);
    await client.query('RESET statement_timeout').catch(() => {});
    await client.query("SET statement_timeout = '15s'").catch(() => {});
  }
}

async function probeProduction(): Promise<void> {
  const q = `misericordia renovada ao amanhecer ${Date.now()}`;
  const url = `${API_BASE}/api/v1/search/verses?q=${encodeURIComponent(q)}&translation=NVA&limit=5`;
  console.log(`\n--- Busca de produção sem cache: "${q}" ---`);
  const t0 = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
  const body = (await res.json()) as { meta?: Record<string, unknown> };
  console.log(
    `HTTP ${res.status} em ${Date.now() - t0} ms; meta = ${JSON.stringify(body.meta ?? null)}`,
  );
}

async function main(): Promise<void> {
  const conn = process.env.DIRECT_URL;
  if (!conn) throw new Error('DIRECT_URL ausente.');
  const port = new URL(conn).port;
  if (port !== '5432') {
    throw new Error(`DIRECT_URL precisa da porta 5432 (recebido "${port}").`);
  }
  console.log('✓ DIRECT_URL na porta 5432 (modo sessão).');

  assertNoIngestionRun();

  const client = new Client({
    connectionString: conn,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET statement_timeout = '15s'");
    await assertDbGuards(client);
    await measure(client, 'ANTES');
    await dropOldIndex(client);
    await assertDbGuards(client);
    await vacuum(client);
    await measure(client, 'DEPOIS');
  } finally {
    await client.end();
  }
  await probeProduction();
}

main().catch((err) => {
  console.error('\n❌ Etapa 10 abortada:', (err as Error).message);
  process.exit(1);
});
