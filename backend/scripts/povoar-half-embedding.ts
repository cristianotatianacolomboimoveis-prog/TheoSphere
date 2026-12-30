import 'dotenv/config';
import { Client } from 'pg';

/**
 * Etapa 2 da reordenação por halfvec: povoa "BibleVerseHalfEmbedding" para uma
 * tradução específica em lotes de 200 por keyset em `id`.
 *
 *   cd backend && npx ts-node scripts/povoar-half-embedding.ts --translation NVA
 *
 * Travas:
 *  - janela noturna obrigatória (22:00–05:59 BRT), parando sozinho às 05:30 BRT;
 *  - conexão única via DIRECT_URL (porta 5432), statement_timeout = 15s, lock_timeout = 5s;
 *  - checa pg_stat_progress_vacuum antes e a cada 20 lotes;
 *  - pausa de 500 ms entre lotes; para se um lote passar de 10 s ou falhar.
 */

const BATCH_SIZE = 200;
const PAUSE_MS = 500;
const MAX_BATCH_MS = 10_000;

function parseTranslationArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--translation' && argv[i + 1]) {
      return argv[i + 1].trim().toUpperCase();
    }
    if (argv[i].startsWith('--translation=')) {
      return argv[i].slice('--translation='.length).trim().toUpperCase();
    }
  }
  throw new Error(
    'Uso obrigatório: --translation <SIGLA> (ex.: --translation NVA)',
  );
}

function getBrtTime(): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date());
  const hour =
    Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10) %
    24;
  const minute = Number.parseInt(
    parts.find((p) => p.type === 'minute')?.value ?? '0',
    10,
  );
  return { hour, minute };
}

function isInNightWindow(hour: number): boolean {
  return hour >= 22 || hour < 6;
}

function shouldStopForMorning(hour: number, minute: number): boolean {
  return hour === 5 && minute >= 30;
}

async function assertNoVacuumOnTargets(client: Client): Promise<void> {
  const res = await client.query<{ rel: string }>(
    `SELECT relid::regclass::text AS rel
     FROM pg_stat_progress_vacuum
     WHERE relid::regclass::text IN ('"BibleVerse"', 'BibleVerse', '"BibleVerseHalfEmbedding"', 'BibleVerseHalfEmbedding')`,
  );
  if (res.rowCount && res.rowCount > 0) {
    throw new Error(
      `ABORTADO: vacuum em andamento em ${res.rows.map((r) => r.rel).join(', ')}`,
    );
  }
}

const PROD_CHECK_PHRASES = [
  'justica divina e misericordia eterna',
  'esperanca firme na promessa fiel',
  'caminho reto diante do Senhor',
  'sabedoria pura que vem do alto',
  'cordeiro santo digno de louvor',
  'paz perfeita que excede todo entendimento',
  'graca abundante sobre os humildes',
  'rocha eterna e refugio seguro',
];

function randSuffix(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz';
  let s = '';
  for (let i = 0; i < 6; i++)
    s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

async function checkProdSearch(batchNum: number): Promise<number> {
  const phrase =
    PROD_CHECK_PHRASES[Math.floor(batchNum / 50) % PROD_CHECK_PHRASES.length];
  const q = `${phrase} ${randSuffix()}`;
  const url = `https://theosphere.onrender.com/api/v1/search/verses?q=${encodeURIComponent(q)}&translation=NVA&limit=5`;
  const res = await fetch(url);
  if (res.status !== 200) {
    throw new Error(
      `Busca em produção retornou HTTP ${res.status} no lote ${batchNum} (q="${q}")`,
    );
  }
  const body = (await res.json()) as { meta?: { timing?: { dbMs?: number } } };
  const dbMs = body?.meta?.timing?.dbMs;
  if (typeof dbMs !== 'number' || dbMs > 8000) {
    throw new Error(
      `Busca em produção com dbMs=${dbMs} (> 8000 ms) no lote ${batchNum} (q="${q}")`,
    );
  }
  return dbMs;
}

async function main() {
  const translation = parseTranslationArg(process.argv.slice(2));
  const dayAuthorized = process.env.POVOAR_AUTORIZADO_DIA === '1';
  const batchSize = dayAuthorized ? 100 : BATCH_SIZE;
  const pauseMs = dayAuthorized ? 1500 : PAUSE_MS;
  const maxBatchMs = dayAuthorized ? 5_000 : MAX_BATCH_MS;

  const startTime = getBrtTime();
  if (!isInNightWindow(startTime.hour) && !dayAuthorized) {
    console.error(
      `RECUSADO: hora atual em BRT é ${String(startTime.hour).padStart(2, '0')}:${String(startTime.minute).padStart(2, '0')}. Janela permitida: 22:00–05:59 BRT.`,
    );
    process.exit(2);
  }

  const connStr = process.env.DIRECT_URL;
  if (!connStr) {
    throw new Error('DIRECT_URL ausente');
  }
  const url = new URL(connStr);
  if (url.port && url.port !== '5432') {
    throw new Error(`Porta inválida (${url.port}): use DIRECT_URL (5432)`);
  }

  const client = new Client({
    connectionString: connStr,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  let lastId = '';
  let batchCount = 0;
  let totalProcessed = 0;
  let totalInserted = 0;
  let sumBatchMs = 0;

  try {
    await client.query("SET statement_timeout = '15s'");
    await client.query("SET lock_timeout = '5s'");
    await assertNoVacuumOnTargets(client);

    console.log(
      `Iniciando povoamento de BibleVerseHalfEmbedding para ${translation} (modo=${dayAuthorized ? 'DIA_AUTORIZADO' : 'NOITE'}, lotes=${batchSize}, pausa=${pauseMs} ms, maxLote=${maxBatchMs} ms)...`,
    );

    while (true) {
      if (!dayAuthorized) {
        const nowBrt = getBrtTime();
        if (shouldStopForMorning(nowBrt.hour, nowBrt.minute)) {
          console.log(
            `PARADA PREVENTIVA (05:30 BRT atingido). Progresso salvo até id="${lastId}", linhas=${totalProcessed}, lotes=${batchCount}.`,
          );
          break;
        }
      }

      if (batchCount > 0 && batchCount % 20 === 0) {
        await assertNoVacuumOnTargets(client);
      }

      const t0 = Date.now();
      const res = await client.query<{
        lote_count: number;
        inserted_count: number;
        last_id: string | null;
      }>(
        `WITH lote AS (
           SELECT id, translation, embedding
           FROM "BibleVerse"
           WHERE translation = $1 AND embedding IS NOT NULL AND id > $2
           ORDER BY id ASC
           LIMIT $3
         ),
         ins AS (
           INSERT INTO "BibleVerseHalfEmbedding" ("id", "translation", "embedding")
           SELECT id, translation, embedding::halfvec(768)
           FROM lote
           ON CONFLICT ("id") DO NOTHING
           RETURNING 1
         )
         SELECT (SELECT count(*)::int FROM lote) AS lote_count,
                (SELECT count(*)::int FROM ins) AS inserted_count,
                (SELECT max(id) FROM lote) AS last_id`,
        [translation, lastId, batchSize],
      );
      const batchMs = Date.now() - t0;

      const row = res.rows[0];
      const loteCount = row?.lote_count ?? 0;
      const insertedCount = row?.inserted_count ?? 0;
      if (loteCount === 0 || !row?.last_id) {
        break;
      }

      batchCount += 1;
      totalProcessed += loteCount;
      totalInserted += insertedCount;
      sumBatchMs += batchMs;
      lastId = row.last_id;

      if (batchMs > maxBatchMs) {
        throw new Error(
          `Lote #${batchCount} levou ${batchMs} ms (> ${maxBatchMs} ms). Parando em id="${lastId}", linhas=${totalProcessed}.`,
        );
      }

      if (batchCount % 20 === 0) {
        const avgMs = Math.round((sumBatchMs / batchCount) * 10) / 10;
        console.log(
          `[Lote ${batchCount}] linhas_processadas=${totalProcessed} | media_lote=${avgMs} ms | ultimo_id=${lastId}`,
        );
      }

      if (dayAuthorized && batchCount % 50 === 0) {
        const prodDbMs = await checkProdSearch(batchCount);
        console.log(
          `[Sonda Prod Lote ${batchCount}] HTTP 200 | dbMs=${prodDbMs} ms`,
        );
      }

      if (loteCount < batchSize) {
        break;
      }

      await new Promise((r) => setTimeout(r, pauseMs));
    }

    const avgMs =
      batchCount > 0 ? Math.round((sumBatchMs / batchCount) * 10) / 10 : 0;
    console.log(
      `CONCLUIDO: translation=${translation} | lotes=${batchCount} | linhas_processadas=${totalProcessed} | linhas_inseridas=${totalInserted} | media_lote=${avgMs} ms | ultimo_id=${lastId}`,
    );
  } catch (err) {
    console.error(
      `ERRO (lotes=${batchCount}, linhas=${totalProcessed}, ultimo_id="${lastId}"):`,
      (err as Error).message,
    );
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

void main();
