import 'dotenv/config';
import { Client } from 'pg';
import { EmbeddingService } from '../src/rag/embedding.service';
import { formatVectorLiteral } from '../src/common/binary-vector-search';

/**
 * Parte 3 (somente leitura, só após as 22h BRT): mede Recall@10, Recall@20,
 * mediana de execução e buffers (hit/read) para P in {200, 150, 100}
 * nas traduções BLIVRE (15 consultas PT) e KJV (15 consultas EN).
 *
 *   cd backend && npx ts-node scripts/medir-recall-por-p.ts
 *
 * Travas:
 *  - recusa rodar antes das 22h BRT (janela permitida: 22:00–05:59 BRT);
 *  - 1 única conexão (DIRECT_URL ?? DATABASE_URL), statement_timeout = '15s';
 *  - aborta se pg_stat_progress_vacuum não vier vazio;
 *  - transação READ ONLY;
 *  - valida P=200 contra a Etapa 7.4 (±1 p.p.) antes de testar P=150 e P=100.
 */

const P_VALUES = [200, 150, 100] as const;
const READ_BATCH_SIZE = 1000;

const PT_QUERIES = [
  'amor de Deus',
  'justificação pela fé',
  'o bom pastor',
  'criação dos céus e da terra',
  'graça e paz vos sejam multiplicadas',
  'o Senhor é o meu pastor e nada me faltará',
  'no princípio era o Verbo e o Verbo estava com Deus',
  'porque Deus amou o mundo de tal maneira',
  'tudo posso naquele que me fortalece',
  'a soberania de Deus nas aflições',
  'ressurreição dos mortos e vida eterna',
  'lâmpada para os meus pés é a tua palavra',
  'o salário do pecado é a morte',
  'combati o bom combate terminei a corrida guardei a fé',
  'reconciliação e perdão de pecados',
];

const EN_QUERIES = [
  'love of God',
  'justification by faith',
  'the good shepherd',
  'creation of heaven and earth',
  'the Lord is my shepherd I shall not want',
  'in the beginning was the Word and the Word was with God',
  'for God so loved the world that he gave his only begotten Son',
  'I can do all things through Christ which strengtheneth me',
  'for all have sinned and come short of the glory of God',
  'the wages of sin is death but the gift of God is eternal life',
  'all things work together for good to them that love God',
  'thy word is a lamp unto my feet and a light unto my path',
  'I have fought a good fight I have finished my course',
  'resurrection of the dead and eternal life',
  'providence and sovereignty of God in affliction',
];

const BASELINE_74 = {
  BLIVRE: { r10: 97.3, r20: 95.7 },
  // referência remedida em 2026-12-29 (KJV completa desde a Etapa 10, vetores refeitos sem números de Strong, Jó 19–42 inserido); a Etapa 7.4 (94,0/90,0) usava outro conjunto de versículos
  KJV: { r10: 98.7, r20: 98.0 },
} as const;

const PROD_SQL = `
  WITH candidatos AS (
    SELECT id, "bookId", chapter, verse, translation, text, embedding
    FROM "BibleVerse"
    WHERE embedding IS NOT NULL
      AND ($1::text IS NULL OR translation = $1)
    ORDER BY binary_quantize(embedding)::bit(768) <~> binary_quantize($2::vector)::bit(768)
    LIMIT $3
  )
  SELECT id, (embedding <=> $2::vector) AS distance
  FROM candidatos
  ORDER BY distance
  LIMIT $4;
`;

interface VerseMemoryItem {
  id: string;
  vec: Float32Array;
  norm: number;
}

function getBrtHour(): number {
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    hour12: false,
    hour: '2-digit',
  }).format(new Date());
  return Number.parseInt(hourStr, 10) % 24;
}

function parseVectorText(raw: string): Float32Array {
  const trimmed =
    raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const parts = trimmed.split(',');
  const arr = new Float32Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    arr[i] = Number.parseFloat(parts[i]);
  }
  return arr;
}

function computeNorm(vec: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  return Math.sqrt(sum);
}

function computeCosineDistance(
  qVec: Float32Array,
  qNorm: number,
  vVec: Float32Array,
  vNorm: number,
): number {
  if (qNorm === 0 || vNorm === 0) return 1.0;
  let dot = 0;
  for (let i = 0; i < qVec.length; i++) dot += qVec[i] * vVec[i];
  return 1 - dot / (qNorm * vNorm);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function assertNoVacuum(client: Client): Promise<void> {
  const res = await client.query<{ rel: string }>(
    'SELECT relid::regclass::text AS rel FROM pg_stat_progress_vacuum',
  );
  if (res.rowCount && res.rowCount > 0) {
    throw new Error(
      `ABORTADO: vacuum em andamento em ${res.rows.map((r) => r.rel).join(', ')}`,
    );
  }
}

async function loadTranslationVectors(
  client: Client,
  translation: string,
): Promise<VerseMemoryItem[]> {
  const items: VerseMemoryItem[] = [];
  let lastId = '';
  let hasMore = true;
  while (hasMore) {
    const res = await client.query<{ id: string; emb: string }>(
      `SELECT id, embedding::text AS emb
       FROM "BibleVerse"
       WHERE translation = $1 AND embedding IS NOT NULL AND id > $2
       ORDER BY id ASC
       LIMIT $3`,
      [translation, lastId, READ_BATCH_SIZE],
    );
    for (const row of res.rows) {
      const vec = parseVectorText(row.emb);
      items.push({ id: row.id, vec, norm: computeNorm(vec) });
      lastId = row.id;
    }
    if (res.rows.length < READ_BATCH_SIZE) hasMore = false;
  }
  return items;
}

async function main() {
  const brtHour = getBrtHour();
  if (brtHour >= 6 && brtHour < 22) {
    console.error(
      `RECUSADO: hora atual em BRT é ${String(brtHour).padStart(2, '0')}h. Este script só roda após as 22h BRT (22:00–05:59 BRT).`,
    );
    process.exit(2);
  }

  const connStr = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!connStr) {
    throw new Error('DIRECT_URL e DATABASE_URL ausentes');
  }

  const client = new Client({
    connectionString: connStr,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  const embeddingService = new EmbeddingService();
  const summaryRows: Array<{
    p: number;
    translation: string;
    recall10: number;
    recall20: number;
    medianExecMs: number;
    meanExecMs: number;
    explainExecMs: number;
    hit: number;
    read: number;
  }> = [];

  try {
    await client.query("SET statement_timeout = '15s'");
    await assertNoVacuum(client);

    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL hnsw.ef_search = 200;');
    await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order';");

    for (const translation of ['BLIVRE', 'KJV'] as const) {
      const queries = translation === 'BLIVRE' ? PT_QUERIES : EN_QUERIES;
      console.log(`\n=== Carregando vetores de ${translation} ===`);
      const corpus = await loadTranslationVectors(client, translation);
      console.log(`Carregados ${corpus.length} versículos de ${translation}.`);

      // Gera embeddings das 15 consultas e calcula gabarito exato local UMA única vez
      const prepared: Array<{
        qText: string;
        qLiteral: string;
        exactTop10Set: Set<string>;
        exactTop20Set: Set<string>;
      }> = [];
      for (const qText of queries) {
        const embRes = await embeddingService.createEmbedding(qText);
        const qVec = new Float32Array(embRes.vector);
        const qNorm = computeNorm(qVec);
        const qLiteral = formatVectorLiteral(embRes.vector);

        const scored = corpus.map((item) => ({
          id: item.id,
          dist: computeCosineDistance(qVec, qNorm, item.vec, item.norm),
        }));
        scored.sort((a, b) => a.dist - b.dist);
        const exactTop20 = scored.slice(0, 20).map((s) => s.id);
        prepared.push({
          qText,
          qLiteral,
          exactTop10Set: new Set(exactTop20.slice(0, 10)),
          exactTop20Set: new Set(exactTop20),
        });
      }

      // Libera corpus da RAM antes de rodar as consultas no banco
      corpus.length = 0;

      // Aquecimento: roda cada consulta uma vez sem medir tempo para evitar cache frio só em P=200
      for (const item of prepared) {
        await client.query<{ id: string }>(PROD_SQL, [
          translation,
          item.qLiteral,
          P_VALUES[0],
          20,
        ]);
      }

      for (const p of P_VALUES) {
        const r10List: number[] = [];
        const r20List: number[] = [];
        const execList: number[] = [];

        for (const item of prepared) {
          const t0 = Date.now();
          const res = await client.query<{ id: string }>(PROD_SQL, [
            translation,
            item.qLiteral,
            p,
            20,
          ]);
          execList.push(Date.now() - t0);

          const prodTop20 = res.rows.map((r) => r.id);
          const prodTop10 = prodTop20.slice(0, 10);
          r10List.push(
            prodTop10.filter((id) => item.exactTop10Set.has(id)).length / 10,
          );
          r20List.push(
            prodTop20.filter((id) => item.exactTop20Set.has(id)).length / 20,
          );
        }

        // EXPLAIN (ANALYZE, BUFFERS) da 1ª consulta para registrar hit/read deste P
        const ex = await client.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${PROD_SQL}`,
          [translation, prepared[0].qLiteral, p, 20],
        );
        const root = ex.rows[0]['QUERY PLAN'][0];
        const recall10 =
          Math.round(
            (r10List.reduce((a, b) => a + b, 0) / r10List.length) * 1000,
          ) / 10;
        const recall20 =
          Math.round(
            (r20List.reduce((a, b) => a + b, 0) / r20List.length) * 1000,
          ) / 10;
        const meanExecMs =
          Math.round(
            (execList.reduce((a, b) => a + b, 0) / execList.length) * 10,
          ) / 10;
        const row = {
          p,
          translation,
          recall10,
          recall20,
          medianExecMs: Math.round(median(execList) * 10) / 10,
          meanExecMs,
          explainExecMs: Math.round(root['Execution Time'] * 10) / 10,
          hit: root.Plan['Shared Hit Blocks'] ?? 0,
          read: root.Plan['Shared Read Blocks'] ?? 0,
        };
        summaryRows.push(row);
        console.log(JSON.stringify(row));

        if (p === 200) {
          const base = BASELINE_74[translation];
          const diff10 = Math.abs(recall10 - base.r10);
          const diff20 = Math.abs(recall20 - base.r20);
          if (diff10 > 1.0 || diff20 > 1.0) {
            throw new Error(
              `P=200 divergiu da Etapa 7.4 em ${translation}: obtido ${recall10}%/${recall20}% vs esperado ${base.r10}%/${base.r20}%`,
            );
          }
        }
      }
    }

    await client.query('COMMIT');

    console.log('\n=== RESUMO (P x Tradução) ===');
    console.table(summaryRows);

    const eligible = [...P_VALUES]
      .sort((a, b) => a - b)
      .find((p) => {
        const blivre = summaryRows.find(
          (r) => r.p === p && r.translation === 'BLIVRE',
        );
        const kjv = summaryRows.find(
          (r) => r.p === p && r.translation === 'KJV',
        );
        return blivre && kjv && blivre.recall10 >= 95.0 && kjv.recall10 >= 92.0;
      });
    console.log(
      eligible
        ? `Recomendação: menor P elegível = ${eligible} (BLIVRE Recall@10 >= 95% e KJV Recall@10 >= 92%).`
        : 'Recomendação: nenhum P testado atendeu simultaneamente BLIVRE >= 95% e KJV >= 92%.',
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('ERRO:', (err as Error).message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

void main();
