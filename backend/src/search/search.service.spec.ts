import { Test, TestingModule } from '@nestjs/testing';
import { SearchService, computeEfSearch } from './search.service';
import {
  EmbeddingService,
  EmbeddingUnavailableError,
  EmbeddingResult,
} from '../rag/embedding.service';
import { PrismaService } from '../prisma.service';

/**
 * Unit tests for SearchService.
 *
 * The two retrievers (vectorSearch, keywordSearch) are private and use
 * raw SQL we can't easily exercise without a live Postgres + pgvector;
 * those are best covered by an e2e against a containerized DB.
 *
 * What we DO cover here:
 *   - The pure RRF fusion algorithm (the one piece of business logic
 *     that has tricky edge cases: presence in one vs both retrievers,
 *     stable ordering, limit, k-smoothing).
 *   - The short-query guard.
 *   - Graceful degradation when both retrievers throw.
 */
describe('SearchService', () => {
  let service: SearchService;
  let prisma: {
    $queryRaw: jest.Mock;
    $queryRawUnsafe: jest.Mock;
    $transaction: jest.Mock;
    $executeRawUnsafe: jest.Mock;
    bibleVerse: { findMany: jest.Mock };
  };
  let embeddings: { createEmbedding: jest.Mock };

  beforeEach(async () => {
    prisma = {
      $queryRaw: jest.fn(),
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      bibleVerse: { findMany: jest.fn().mockResolvedValue([]) },
    };
    embeddings = { createEmbedding: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SearchService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingService, useValue: embeddings },
      ],
    }).compile();

    service = module.get(SearchService);
  });

  describe('input guard', () => {
    it('returns [] for empty query', async () => {
      expect(await service.hybridSearchVerses('')).toEqual([]);
      expect(await service.hybridSearchVerses('  ')).toEqual([]);
    });

    it('returns [] for 1-char query', async () => {
      expect(await service.hybridSearchVerses('a')).toEqual([]);
    });
  });

  describe('graceful degradation', () => {
    it('returns [] when both retrievers fail', async () => {
      embeddings.createEmbedding.mockRejectedValue(new Error('boom'));
      prisma.$queryRaw.mockRejectedValue(new Error('db down'));
      const out = await service.hybridSearchVerses('grace');
      expect(out).toEqual([]);
    });
  });

  const vectorRow = (id = 'v1', ef: unknown = '200') => ({
    id,
    bookId: 1,
    chapter: 1,
    verse: 1,
    translation: 'BLIVRE',
    text: 'No princípio...',
    distance: 0.05,
    ...(ef !== undefined ? { ef_search_effective: ef } : {}),
  });

  /**
   * Drive the public method with synthetic retriever output by mocking
   * $queryRaw call-by-call. The first $queryRaw is vector, the second
   * is keyword (matching the order in hybridSearchVerses).
   * (Içado para o escopo externo na auditoria 2026-07-21 — também usado
   * pelas suítes de reference-detection e advancedSearch.)
   */
  const setRetrieverResults = (
    vec: Array<{ id: string; distance: number; text: string }>,
    kw: Array<{ id: string; rank: number; text: string }>,
  ) => {
    embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
    const vectorRows = vec.map((v) => ({
      id: v.id,
      bookId: 1,
      chapter: 1,
      verse: 1,
      translation: 'KJV',
      text: v.text,
      distance: v.distance,
      ef_search_effective: '200',
    }));
    const keywordRows = kw.map((k) => ({
      id: k.id,
      bookId: 1,
      chapter: 1,
      verse: 1,
      translation: 'KJV',
      text: k.text,
      rank: k.rank,
    }));
    // Vector and keyword are racing under Promise.all; the keyword retriever
    // doesn't await an embedding so it can hit $queryRaw first. Dispatch by
    // inspecting the tagged-template SQL fragments instead of relying on order.
    prisma.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
      const sql = strings.join(' ');
      if (sql.includes('to_tsvector')) return Promise.resolve(keywordRows);
      return Promise.resolve([]);
    });
    prisma.$queryRawUnsafe.mockImplementation(() =>
      Promise.resolve(vectorRows),
    );
  };

  describe('RRF fusion', () => {
    it('boosts documents that appear in BOTH retrievers above singletons', async () => {
      setRetrieverResults(
        [
          { id: 'A', distance: 0.1, text: 'shared' }, // vec rank 1
          { id: 'B', distance: 0.2, text: 'vec only' }, // vec rank 2
        ],
        [
          { id: 'A', rank: 0.9, text: 'shared' }, // kw rank 1
          { id: 'C', rank: 0.5, text: 'kw only' }, // kw rank 2
        ],
      );

      const out = await service.hybridSearchVerses('grace');

      // A appears in both → highest fused score
      expect(out[0].id).toBe('A');
      expect(out[0].vectorRank).toBe(1);
      expect(out[0].keywordRank).toBe(1);

      // B and C are singletons; B and C should both have score = 1 / (60 + 2)
      const b = out.find((h) => h.id === 'B')!;
      const c = out.find((h) => h.id === 'C')!;
      expect(b.score).toBeCloseTo(1 / 62, 10);
      expect(c.score).toBeCloseTo(1 / 62, 10);
      // A's score = 1/(60+1) + 1/(60+1) = 2/61 — strictly greater
      expect(out[0].score).toBeGreaterThan(b.score);
    });

    it('respects the limit parameter', async () => {
      const vec = Array.from({ length: 30 }, (_, i) => ({
        id: `V${i}`,
        distance: i * 0.01,
        text: 't',
      }));
      setRetrieverResults(vec, []);
      const out = await service.hybridSearchVerses('grace', { limit: 5 });
      expect(out).toHaveLength(5);
      // First result should be V0 (rank 1, smallest distance)
      expect(out[0].id).toBe('V0');
    });

    it('marks vectorRank null for keyword-only hits and vice-versa', async () => {
      setRetrieverResults(
        [{ id: 'V1', distance: 0.1, text: 'v' }],
        [{ id: 'K1', rank: 0.9, text: 'k' }],
      );
      const out = await service.hybridSearchVerses('grace');
      const v = out.find((h) => h.id === 'V1')!;
      const k = out.find((h) => h.id === 'K1')!;
      expect(v.vectorRank).toBe(1);
      expect(v.keywordRank).toBeNull();
      expect(k.vectorRank).toBeNull();
      expect(k.keywordRank).toBe(1);
    });

    it('returns [] when neither retriever finds anything', async () => {
      setRetrieverResults([], []);
      expect(await service.hybridSearchVerses('grace')).toEqual([]);
    });

    it('caps poolSize and limit to safe maxima', async () => {
      // limit > 100 should still produce ≤ 100 results
      const big = Array.from({ length: 250 }, (_, i) => ({
        id: `V${i}`,
        distance: i * 0.001,
        text: 't',
      }));
      setRetrieverResults(big.slice(0, 200), []);
      const out = await service.hybridSearchVerses('grace', {
        limit: 999,
        poolSize: 999,
      });
      expect(out.length).toBeLessThanOrEqual(100);
    });
  });

  describe('reference detection', () => {
    it('REGRESSÃO: "1 Corinthians 13" resolve como referência (nomes EN ordinais)', async () => {
      prisma.bibleVerse.findMany.mockResolvedValue([
        {
          id: 'v1',
          bookId: 46,
          chapter: 13,
          verse: 1,
          translation: 'KJV',
          text: 'Though I speak...',
        },
      ]);

      const out = await service.hybridSearchVerses('1 Corinthians 13');

      expect(prisma.bibleVerse.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ bookId: 46, chapter: 13 }),
        }),
      );
      expect(out).toHaveLength(1);
      expect(out[0].score).toBe(1.0);
      // Nenhum retriever é acionado quando a referência resolve
      expect(embeddings.createEmbedding).not.toHaveBeenCalled();
    });

    it('referência PT com versículo filtra o versículo exato', async () => {
      prisma.bibleVerse.findMany.mockResolvedValue([
        {
          id: 'v1',
          bookId: 43,
          chapter: 3,
          verse: 16,
          translation: 'BLIVRE',
          text: 'Porque Deus amou o mundo...',
        },
      ]);

      await service.hybridSearchVerses('João 3:16');

      expect(prisma.bibleVerse.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ bookId: 43, chapter: 3, verse: 16 }),
        }),
      );
    });

    it('livro desconhecido cai no pipeline híbrido', async () => {
      setRetrieverResults([], []);
      await service.hybridSearchVerses('Enoque 3');
      expect(prisma.bibleVerse.findMany).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).toHaveBeenCalled(); // retriever keyword
    });
  });

  /**
   * meta.vectorArm — o controller expõe `(data as any).vectorStatus` como
   * `meta.vectorArm` na resposta HTTP de /api/v1/search/verses. O service
   * anexa `vectorStatus` no array retornado via Object.defineProperty
   * (não-enumerável), e é isso que garante que uma queda silenciosa do braço
   * vetorial fique visível ao cliente.
   *
   * Regressão que motivou a instrumentação: em 2026-07 os embeddings ficaram
   * NULL em produção por dois meses porque `hybridSearchVerses` engolia a
   * falha do braço vetorial num logger.warn e seguia com [], e a resposta HTTP
   * não distinguia "só casou por keyword porque vetor falhou" de "casou pelos
   * dois". Sem esses testes, essa sinalização pode regredir sem alarme.
   */
  describe('meta.vectorArm exposure', () => {
    it('anexa vectorStatus="ok" quando o retriever vetorial devolve linhas', async () => {
      setRetrieverResults(
        [{ id: 'V1', distance: 0.1, text: 'shared' }],
        [{ id: 'V1', rank: 0.9, text: 'shared' }],
      );
      const out = await service.hybridSearchVerses('grace');
      expect((out as unknown as { vectorStatus: string }).vectorStatus).toBe(
        'ok',
      );
    });

    it('anexa vectorStatus="empty" quando o retriever vetorial devolve []', async () => {
      setRetrieverResults([], [{ id: 'K1', rank: 0.9, text: 'kw only' }]);
      const out = await service.hybridSearchVerses('grace');
      expect((out as unknown as { vectorStatus: string }).vectorStatus).toBe(
        'empty',
      );
      expect(out).toHaveLength(1);
    });

    it('anexa vectorStatus="failed" quando o embedding lança erro', async () => {
      embeddings.createEmbedding.mockRejectedValue(new Error('gemini 429'));
      // Keyword retriever ainda responde para não crashar o pipeline
      prisma.$queryRaw.mockResolvedValue([]);
      const out = await service.hybridSearchVerses('grace');
      expect((out as unknown as { vectorStatus: string }).vectorStatus).toBe(
        'failed',
      );
    });

    it('anexa vectorStatus="failed" quando EmbeddingService lança EmbeddingUnavailableError real', async () => {
      embeddings.createEmbedding.mockRejectedValue(
        new EmbeddingUnavailableError('Gemini 429 quota exceeded'),
      );
      prisma.$queryRaw.mockResolvedValue([
        { id: 'K1', rank: 0.8, text: 'text arm still works' },
      ]);
      const out = await service.hybridSearchVerses('grace');
      expect((out as unknown as { vectorStatus: string }).vectorStatus).toBe(
        'failed',
      );
      expect(out).toHaveLength(1);
      expect(out[0].id).toBe('K1');
    });

    it('vectorStatus não é enumerável — não vaza no JSON.stringify do array de hits', async () => {
      setRetrieverResults([{ id: 'V1', distance: 0.1, text: 't' }], []);
      const out = await service.hybridSearchVerses('grace');
      // Serialização do array não expõe a propriedade lateral (o controller
      // resolve `meta.vectorArm` fora do array, então a UI não deve receber
      // a chave duplicada acidentalmente).
      const parsed = JSON.parse(JSON.stringify(out));
      expect(parsed).toBeInstanceOf(Array);
      expect(
        (parsed as unknown as { vectorStatus?: string }).vectorStatus,
      ).toBeUndefined();
      expect(parsed.embedMs).toBeUndefined();
      expect(parsed.dbMs).toBeUndefined();
      expect(parsed.embedCache).toBeUndefined();
      expect(parsed.vectorPath).toBeUndefined();
      // Acessível diretamente no objeto vivo:
      expect((out as unknown as { vectorStatus: string }).vectorStatus).toBe(
        'ok',
      );
      expect(JSON.stringify(out)).not.toContain('vectorStatus');
      expect(JSON.stringify(out)).not.toContain('ef_search_effective');
    });

    it('expõe embedMs, dbMs, embedCache e vectorPath como propriedades não-enumeráveis', async () => {
      embeddings.createEmbedding.mockResolvedValue(
        new EmbeddingResult(
          new Array(768).fill(0.1),
          'gemini',
          'gemini-embedding-001',
          768,
          'l1',
        ),
      );
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.$queryRawUnsafe.mockResolvedValue([vectorRow('V1', '200')]);

      const out = (await service.hybridSearchVerses('graça e paz')) as any;
      expect(typeof out.embedMs).toBe('number');
      expect(typeof out.dbMs).toBe('number');
      expect(out.embedCache).toBe('l1');
      expect(out.vectorPath).toBe('single');
      expect(out.rerankSource).toBe('full');
      expect(JSON.stringify(out)).not.toContain('embedCache');
      expect(JSON.stringify(out)).not.toContain('vectorPath');
      expect(JSON.stringify(out)).not.toContain('rerankSource');
    });

    describe('RERANK_HALF (reordenação por halfvec)', () => {
      const prevRerank = process.env.RERANK_HALF;
      afterEach(() => {
        if (prevRerank === undefined) {
          delete process.env.RERANK_HALF;
        } else {
          process.env.RERANK_HALF = prevRerank;
        }
      });

      it.each([
        ['ausente', undefined],
        ['off', 'off'],
        ['valor inválido ("true")', 'true'],
        ['valor inválido ("yes")', 'yes'],
      ])(
        'com RERANK_HALF %s, mantém SQL original sem LEFT JOIN/halfvec e expõe rerankSource="full"',
        async (_label, envVal) => {
          if (envVal === undefined) delete process.env.RERANK_HALF;
          else process.env.RERANK_HALF = envVal;
          process.env.VECTOR_INDEX_MODE = 'binary';
          embeddings.createEmbedding.mockResolvedValue(
            new Array(768).fill(0.1),
          );
          prisma.$queryRaw.mockResolvedValue([]);
          prisma.$queryRawUnsafe.mockResolvedValue([vectorRow('V1', '200')]);

          const out = (await service.hybridSearchVerses(
            `rerank off ${_label}`,
          )) as any;

          const sql = String(prisma.$queryRawUnsafe.mock.calls[0][0]);
          expect(sql).toContain('(embedding <=> $2::vector) AS distance');
          expect(sql).not.toContain('BibleVerseHalfEmbedding');
          expect(sql).not.toContain('COALESCE');
          expect(out.rerankSource).toBe('full');
        },
      );

      it('com RERANK_HALF="on" no caminho single, usa LEFT JOIN e COALESCE com halfvec e expõe rerankSource="half"', async () => {
        process.env.RERANK_HALF = 'on';
        process.env.VECTOR_INDEX_MODE = 'binary';
        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockResolvedValue([vectorRow('V1', '200')]);

        const out = (await service.hybridSearchVerses(
          'rerank on single',
        )) as any;

        const sql = String(prisma.$queryRawUnsafe.mock.calls[0][0]);
        expect(sql).toContain(
          'LEFT JOIN "BibleVerseHalfEmbedding" h ON h.id = candidatos.id',
        );
        expect(sql).toContain(
          'COALESCE(h.embedding <=> $2::halfvec(768), candidatos.embedding <=> $2::vector) AS distance',
        );
        expect(sql).toContain(
          "current_setting('hnsw.ef_search', true) AS ef_search_effective",
        );
        expect(out.vectorPath).toBe('single');
        expect(out.rerankSource).toBe('half');
        expect(JSON.stringify(out)).not.toContain('rerankSource');
      });

      it('com RERANK_HALF="on" no caminho fallback ($transaction + SET LOCAL), também usa LEFT JOIN e COALESCE com halfvec', async () => {
        process.env.RERANK_HALF = 'on';
        process.env.VECTOR_INDEX_MODE = 'binary';
        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockImplementation((sql: string) => {
          if (sql.includes('ef_search_effective')) {
            return Promise.resolve([vectorRow('V1', '40')]);
          }
          return Promise.resolve([
            {
              id: 'V-fb',
              bookId: 1,
              chapter: 1,
              verse: 1,
              translation: 'BLIVRE',
              text: 'Texto',
              distance: 0.05,
            },
          ]);
        });

        const out = (await service.hybridSearchVerses(
          'rerank on fallback',
        )) as any;

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        const fallbackSql = String(prisma.$queryRawUnsafe.mock.calls[1][0]);
        expect(fallbackSql).toContain(
          'LEFT JOIN "BibleVerseHalfEmbedding" h ON h.id = candidatos.id',
        );
        expect(fallbackSql).toContain(
          'COALESCE(h.embedding <=> $2::halfvec(768), candidatos.embedding <=> $2::vector) AS distance',
        );
        expect(fallbackSql).not.toContain('ef_search_effective');
        expect(out.vectorPath).toBe('fallback');
        expect(out.rerankSource).toBe('half');
      });
    });

    it('anexa timing por braço (vectorMs, keywordMs, fusionMs, retrieversMs) — não-enumerável', async () => {
      setRetrieverResults(
        [{ id: 'V1', distance: 0.1, text: 'shared' }],
        [{ id: 'K1', rank: 0.9, text: 'kw' }],
      );
      const out = await service.hybridSearchVerses('grace');
      const t = out as unknown as {
        vectorMs: number;
        keywordMs: number;
        fusionMs: number;
        retrieversMs: number;
      };
      // Números finitos, não-negativos. Não asserto <200ms porque isso é
      // meta de produção, não invariante do algoritmo em teste unitário.
      expect(typeof t.vectorMs).toBe('number');
      expect(t.vectorMs).toBeGreaterThanOrEqual(0);
      expect(typeof t.keywordMs).toBe('number');
      expect(t.keywordMs).toBeGreaterThanOrEqual(0);
      expect(typeof t.fusionMs).toBe('number');
      expect(t.fusionMs).toBeGreaterThanOrEqual(0);
      expect(typeof t.retrieversMs).toBe('number');
      // Promise.all: retrieversMs >= max(vectorMs, keywordMs), sempre.
      expect(t.retrieversMs).toBeGreaterThanOrEqual(
        Math.max(t.vectorMs, t.keywordMs),
      );
      // Não enumerável — não vaza no JSON.stringify (o controller expõe via meta.timing).
      const parsed = JSON.parse(JSON.stringify(out));
      expect(
        (parsed as unknown as { vectorMs?: number }).vectorMs,
      ).toBeUndefined();
    });
  });

  describe('advancedSearch — strong:/morph: (InterlinearWord)', () => {
    /**
     * Achata recursivamente a tagged-template do $queryRaw: fragmentos
     * Prisma.sql aninhados chegam como VALUES (não como strings do template
     * externo), então serializamos strings e values intercalados.
     */
    const flatten = (node: unknown): string => {
      if (node == null) return '';
      const maybe = node as { strings?: string[]; values?: unknown[] };
      if (Array.isArray(maybe.strings)) {
        const vals = maybe.values ?? [];
        return maybe.strings
          .map((s, i) => s + (i < vals.length ? flatten(vals[i]) : ''))
          .join('');
      }
      if (Array.isArray(node)) return node.map(flatten).join(' ');
      return typeof node === 'string' ? node : '?';
    };
    const sqlOf = (call: unknown[]): string => {
      const [strings, ...values] = call;
      return flatten({ strings, values });
    };

    it('strong:G26 executa caminho estruturado com EXISTS em InterlinearWord', async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          id: 'v1',
          bookId: 43,
          chapter: 1,
          verse: 1,
          translation: 'TR',
          text: 'Ἐν ἀρχῇ...',
          rank: null,
        },
      ]);

      const { parsed, hits } = await service.advancedSearch('strong:G26');

      expect(parsed.strongId).toBe('G26');
      expect(parsed.hasStructure).toBe(true);
      // Não usa o pipeline híbrido (nenhum embedding)
      expect(embeddings.createEmbedding).not.toHaveBeenCalled();
      const sql = sqlOf(prisma.$queryRaw.mock.calls[0]);
      expect(sql).toContain('"InterlinearWord"');
      expect(sql).toContain('EXISTS');
      expect(hits).toHaveLength(1);
      expect(hits[0].keywordRank).toBe(1);
    });

    it('morph: gera comparação LIKE por prefixo', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      const { parsed } = await service.advancedSearch('morph:V-AAI book:John');

      expect(parsed.morph).toBe('V-AAI');
      const sql = sqlOf(prisma.$queryRaw.mock.calls[0]);
      expect(sql).toContain('LIKE');
      expect(sql).toContain('"InterlinearWord"');
    });

    it('query sem estrutura cai no híbrido', async () => {
      setRetrieverResults([], []);
      const { parsed } = await service.advancedSearch('graça e paz');
      expect(parsed.hasStructure).toBe(false);
      expect(embeddings.createEmbedding).toHaveBeenCalled();
    });
  });

  describe('L1 in-memory cache', () => {
    it('serve referências bíblicas repetidas do cache sem nova consulta ao banco', async () => {
      prisma.bibleVerse.findMany.mockResolvedValue([
        {
          id: 'v1',
          bookId: 43,
          chapter: 3,
          verse: 16,
          translation: 'BLIVRE',
          text: 'Porque Deus amou...',
        },
      ]);

      const first = await service.hybridSearchVerses('João 3:16');
      const second = await service.hybridSearchVerses('João 3:16');

      expect(first).toEqual(second);
      expect(prisma.bibleVerse.findMany).toHaveBeenCalledTimes(1);

      const stats = service.getCacheStats().references;
      expect(stats.hits).toBe(1);
      expect(stats.size).toBe(1);
    });

    it('serve buscas híbridas repetidas do cache sem gerar novo embedding nem rodar SQL', async () => {
      setRetrieverResults(
        [
          {
            id: 'v1',
            text: 'No princípio...',
            distance: 0.1,
          },
        ],
        [],
      );

      const first = await service.hybridSearchVerses('princípio');
      const second = await service.hybridSearchVerses('princípio');

      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect(embeddings.createEmbedding).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1); // 1 vector na primeira chamada
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1); // 1 keyword na primeira chamada

      const stats = service.getCacheStats().hybridQueries;
      expect(stats.hits).toBe(1);
      expect(stats.size).toBe(1);
    });
  });

  describe('Etapa 3: busca em duas fases (binary vector search & computeEfSearch)', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = { ...originalEnv };
    });

    afterAll(() => {
      process.env = originalEnv;
    });

    describe('computeEfSearch', () => {
      it('usa P quando customEfSearch é omitido ou inválido', () => {
        expect(computeEfSearch(200)).toBe(200);
        expect(computeEfSearch(200, '')).toBe(200);
        expect(computeEfSearch(200, '0')).toBe(200);
        expect(computeEfSearch(150, undefined)).toBe(150);
      });

      it('aceita customEfSearch quando for maior ou igual a P', () => {
        expect(computeEfSearch(200, '200')).toBe(200);
        expect(computeEfSearch(200, '400')).toBe(400);
      });

      it('lança erro se ef_search for menor que P para evitar truncamento silencioso', () => {
        expect(() => computeEfSearch(200, '40')).toThrow(
          /hnsw\.ef_search \(40\) must be greater than or equal to candidates P \(200\)/,
        );
        expect(() => computeEfSearch(100, '50')).toThrow(
          /hnsw\.ef_search \(50\) must be greater than or equal to candidates P \(100\)/,
        );
      });
    });

    describe('vectorSearch modes and fallback', () => {
      it('no modo binary com ef_search_effective="200", executa em 1 ida com parâmetro único ($2::vector) sem $transaction e remove ef_search_effective', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';
        process.env.VECTOR_RERANK_CANDIDATES = '200';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockResolvedValue([vectorRow('v1', '200')]);

        const results = (await service.hybridSearchVerses(
          'criação dos céus',
        )) as any;

        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
        expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
        const [queryText, ...params] = prisma.$queryRawUnsafe.mock.calls[0];
        expect(String(queryText)).toContain(
          'binary_quantize(embedding)::bit(768) <~> binary_quantize($2::vector)::bit(768)',
        );
        expect(String(queryText)).toContain(
          '(embedding <=> $2::vector) AS distance',
        );
        expect(String(queryText)).toContain(
          "current_setting('hnsw.ef_search', true) AS ef_search_effective",
        );
        const vectorParams = params.filter(
          (p: unknown) => typeof p === 'string' && p.startsWith('['),
        );
        expect(vectorParams).toHaveLength(1);
        expect(results).toHaveLength(1);
        expect(results.vectorPath).toBe('single');
        expect(
          Object.prototype.hasOwnProperty.call(
            results[0],
            'ef_search_effective',
          ),
        ).toBe(false);
      });

      it.each([
        ['ef_search_effective="40"', '40'],
        ['ef_search_effective=null', null],
        ['ef_search_effective="abc"', 'abc'],
      ])(
        'no modo binary, se o caminho rápido devolver %s, descarta e cai no fallback ($transaction + SET LOCAL com parâmetro único)',
        async (_label, efValue) => {
          process.env.VECTOR_INDEX_MODE = 'binary';
          process.env.VECTOR_RERANK_CANDIDATES = '200';

          embeddings.createEmbedding.mockResolvedValue(
            new Array(768).fill(0.1),
          );
          prisma.$queryRaw.mockResolvedValue([]);
          prisma.$queryRawUnsafe.mockImplementation((sql: string) => {
            if (sql.includes('ef_search_effective')) {
              return Promise.resolve([vectorRow('stale-ignored', efValue)]);
            }
            return Promise.resolve([
              {
                id: 'v-fallback',
                bookId: 1,
                chapter: 1,
                verse: 1,
                translation: 'BLIVRE',
                text: 'Resultado do fallback',
                distance: 0.04,
              },
            ]);
          });

          const results = (await service.hybridSearchVerses(
            `fallback-${String(efValue)}`,
          )) as any;

          expect(prisma.$transaction).toHaveBeenCalledTimes(1);
          expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
            expect.stringContaining('SET LOCAL hnsw.ef_search = 200'),
          );
          const fallbackCall = prisma.$queryRawUnsafe.mock.calls.find(
            (call: any[]) => !String(call[0]).includes('ef_search_effective'),
          );
          expect(fallbackCall).toBeDefined();
          expect(String(fallbackCall[0])).toContain('$2::vector');
          const vectorParams = fallbackCall
            .slice(1)
            .filter((p: unknown) => typeof p === 'string' && p.startsWith('['));
          expect(vectorParams).toHaveLength(1);
          expect(results).toHaveLength(1);
          expect(results[0].id).toBe('v-fallback');
          expect(results.vectorPath).toBe('fallback');
        },
      );

      it('no modo binary, se o caminho rápido devolver 0 linhas, cai no fallback ($transaction + SET LOCAL)', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';
        process.env.VECTOR_RERANK_CANDIDATES = '200';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockImplementation((sql: string) => {
          if (sql.includes('ef_search_effective')) return Promise.resolve([]);
          return Promise.resolve([
            {
              id: 'v-zero-fallback',
              bookId: 1,
              chapter: 1,
              verse: 1,
              translation: 'BLIVRE',
              text: 'Fallback 0 linhas',
              distance: 0.05,
            },
          ]);
        });

        const results = (await service.hybridSearchVerses(
          'zero linhas fast path',
        )) as any;

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(results[0].id).toBe('v-zero-fallback');
        expect(results.vectorPath).toBe('fallback');
      });

      it('com HNSW_EF_SEARCH=400 (> 200), vai direto ao caminho atual ($transaction + SET LOCAL) sem tentar 1 ida', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';
        process.env.VECTOR_RERANK_CANDIDATES = '200';
        process.env.HNSW_EF_SEARCH = '400';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockResolvedValue([
          {
            id: 'v-400',
            bookId: 1,
            chapter: 1,
            verse: 1,
            translation: 'BLIVRE',
            text: 'Override 400',
            distance: 0.03,
          },
        ]);

        const results = (await service.hybridSearchVerses(
          'override ef 400',
        )) as any;

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
          expect.stringContaining('SET LOCAL hnsw.ef_search = 400'),
        );
        const fastCalls = prisma.$queryRawUnsafe.mock.calls.filter(
          (call: any[]) => String(call[0]).includes('ef_search_effective'),
        );
        expect(fastCalls).toHaveLength(0);
        expect(results.vectorPath).toBe('fallback');
      });

      it('no modo binary, o SQL inclui WHERE embedding IS NOT NULL para casar com o índice parcial', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';
        process.env.VECTOR_RERANK_CANDIDATES = '200';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockResolvedValue([vectorRow('v1', '200')]);

        await service.hybridSearchVerses('teste indice parcial');

        const vectorQueryCall = prisma.$queryRawUnsafe.mock.calls.find(
          (call: any[]) => String(call[0]).includes('binary_quantize'),
        );
        expect(vectorQueryCall).toBeDefined();
        expect(String(vectorQueryCall[0])).toContain(
          'WHERE embedding IS NOT NULL',
        );
      });

      it('no modo binary, passa { timeout: 15000, maxWait: 5000 } ao $transaction no fallback (padrão do Prisma é 5 s)', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';
        process.env.VECTOR_RERANK_CANDIDATES = '200';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);

        await service.hybridSearchVerses('timeout da transação binária');

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        const options = prisma.$transaction.mock.calls[0][1];
        expect(options).toBeDefined();
        expect(options.timeout).toBe(15000);
        expect(options.maxWait).toBe(5000);
      });

      it('ajusta P para ser no mínimo o poolSize pedido quando VECTOR_RERANK_CANDIDATES for menor', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';
        process.env.VECTOR_RERANK_CANDIDATES = '50';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRawUnsafe.mockResolvedValue([]);

        // poolSize 100 maior que baseP 50
        await service.hybridSearchVerses('salvação eterna', { poolSize: 100 });

        expect(prisma.$transaction).toHaveBeenCalled();
        // Como poolSize é 100 e P base era 50, P e ef_search sobem para 100
        expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
          expect.stringContaining('SET LOCAL hnsw.ef_search = 100'),
        );
        const vectorQueryCall = prisma.$queryRawUnsafe.mock.calls.find(
          (call: any[]) => String(call[0]).includes('embedding'),
        );
        expect(vectorQueryCall).toBeDefined();
        expect(String(vectorQueryCall[0])).toContain(
          'binary_quantize(embedding)::bit(768) <~> binary_quantize($2::vector)::bit(768)',
        );
        expect(vectorQueryCall.slice(1)).toContain(100);
      });

      it('no modo binary, se $transaction rejeitar, o erro propaga, vectorArm vira failed, fullVectorSearch NÃO é chamada e os resultados de keyword voltam', async () => {
        process.env.VECTOR_INDEX_MODE = 'binary';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        // Transação binária falha (ex: timeout ou erro no Postgres)
        prisma.$transaction.mockRejectedValueOnce(
          new Error('relation or operator <~> does not exist'),
        );
        prisma.$queryRawUnsafe.mockResolvedValue([]);
        prisma.$queryRaw.mockResolvedValue([
          {
            id: 'v2',
            bookId: 43,
            chapter: 1,
            verse: 1,
            translation: 'BLIVRE',
            text: 'No princípio era o Verbo...',
            rank: 0.9,
          },
        ]);

        const results = await service.hybridSearchVerses('verbo divino');

        expect(prisma.$transaction).toHaveBeenCalled();
        // fullVectorSearch NÃO foi chamada: nenhum $queryRawUnsafe sem binary_quantize
        const rawCallsWithFullCosine = prisma.$queryRawUnsafe.mock.calls.filter(
          (call: any[]) =>
            String(call[0]).includes('<=>') &&
            !String(call[0]).includes('binary_quantize'),
        );
        expect(rawCallsWithFullCosine).toHaveLength(0);
        // Retornou os resultados de keyword
        expect(results).toHaveLength(1);
        expect(results[0].id).toBe('v2');
        expect((results as any).vectorStatus).toBe('failed');
      });

      it('sem VECTOR_INDEX_MODE no ambiente, adota o padrão binary (Supabase Nano)', async () => {
        delete process.env.VECTOR_INDEX_MODE;

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$transaction.mockImplementation(async (cb: any) => {
          const fakeTx = {
            $executeRawUnsafe: jest.fn().mockResolvedValue(1),
            $queryRawUnsafe: jest.fn().mockResolvedValue([
              {
                id: 'v1',
                bookId: 43,
                chapter: 3,
                verse: 16,
                translation: 'BLIVRE',
                text: 'Porque Deus amou o mundo...',
                similarity: 0.95,
              },
            ]),
          };
          return cb(fakeTx);
        });
        prisma.$queryRawUnsafe.mockResolvedValue([]);
        prisma.$queryRaw.mockResolvedValueOnce([]); // keyword search

        const results = await service.hybridSearchVerses('amor');

        expect(prisma.$transaction).toHaveBeenCalledWith(
          expect.any(Function),
          expect.objectContaining({ timeout: 15000, maxWait: 5000 }),
        );
        expect(results).toHaveLength(1);
        expect(results[0].id).toBe('v1');
      });

      it('no modo full explícito, executa diretamente a query de cosseno sem transação nem binary_quantize', async () => {
        process.env.VECTOR_INDEX_MODE = 'full';

        embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
        prisma.$queryRawUnsafe.mockResolvedValueOnce([
          {
            id: 'v3',
            bookId: 19,
            chapter: 23,
            verse: 1,
            translation: 'BLIVRE',
            text: 'O Senhor é o meu pastor...',
            distance: 0.15,
          },
        ]);
        prisma.$queryRaw.mockResolvedValueOnce([]); // keyword search

        const results = await service.hybridSearchVerses('pastor e nada');

        expect(prisma.$transaction).not.toHaveBeenCalled();
        const vectorQueryCall = prisma.$queryRawUnsafe.mock.calls[0];
        expect(vectorQueryCall).toBeDefined();
        expect(String(vectorQueryCall[0])).not.toContain('binary_quantize');
        expect(String(vectorQueryCall[0])).toContain('<=> $2::vector');
        expect(results).toHaveLength(1);
      });
    });
  });

  describe('Etapa 9.1: Busca Textual sem Acentos com public.theo_unaccent', () => {
    const flatten = (node: unknown): string => {
      if (node == null) return '';
      const maybe = node as { strings?: string[]; values?: unknown[] };
      if (Array.isArray(maybe.strings)) {
        const vals = maybe.values ?? [];
        return maybe.strings
          .map((s, i) => s + (i < vals.length ? flatten(vals[i]) : ''))
          .join('');
      }
      if (Array.isArray(node)) return node.map(flatten).join(' ');
      return typeof node === 'string' ? node : '?';
    };
    const sqlOf = (call: unknown[]): string => {
      const [strings, ...values] = call;
      return flatten({ strings, values });
    };

    it('keywordSearch (via hybridSearchVerses) gera SQL com public.theo_unaccent no WHERE, no ts_rank e na consulta', async () => {
      embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
      prisma.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('plainto_tsquery')) {
          return Promise.resolve([
            {
              id: 'v_kw_1',
              bookId: 45,
              chapter: 1,
              verse: 7,
              translation: 'NVA',
              text: 'Graça e paz a vós...',
              rank: 0.85,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const hits = await service.hybridSearchVerses('graça e paz', {
        translation: 'NVA',
      });
      expect(hits).toHaveLength(1);
      expect(hits[0].id).toBe('v_kw_1');

      // Inspeciona as chamadas ao $queryRaw para encontrar a consulta de keywordSearch
      const kwCall = prisma.$queryRaw.mock.calls.find((call: any) => {
        const sql = sqlOf(call);
        return sql.includes('plainto_tsquery');
      });
      expect(kwCall).toBeDefined();

      const kwSql = sqlOf(kwCall);
      // Exigências da Etapa 9.1:
      // 1. WHERE contém public.theo_unaccent(text)
      expect(kwSql).toContain(
        "to_tsvector('simple', public.theo_unaccent(text)) @@",
      );
      // 2. ts_rank contém public.theo_unaccent(text)
      expect(kwSql).toContain(
        "ts_rank(to_tsvector('simple', public.theo_unaccent(text)),",
      );
      // 3. plainto_tsquery contém public.theo_unaccent( na consulta
      expect(kwSql).toContain(
        "plainto_tsquery('simple', public.theo_unaccent(",
      );
    });

    it('searchAdvanced (com query estruturada) gera SQL com public.theo_unaccent no WHERE, no ts_rank e na consulta', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          id: 'v_adv_1',
          bookId: 45,
          chapter: 1,
          verse: 7,
          translation: 'NVA',
          text: 'Graça e paz a vós...',
          rank: 0.92,
        },
      ]);

      const { hits } = await service.advancedSearch(
        'book:Romans "graça e paz"',
        {
          translation: 'NVA',
        },
      );
      expect(hits).toHaveLength(1);
      expect(hits[0].id).toBe('v_adv_1');

      const advCall = prisma.$queryRaw.mock.calls[0];
      const advSql = sqlOf(advCall);

      // Exigências da Etapa 9.1:
      // 1. WHERE contém public.theo_unaccent("text")
      expect(advSql).toContain(
        'to_tsvector(\'simple\', public.theo_unaccent("text")) @@',
      );
      // 2. ts_rank contém public.theo_unaccent("text")
      expect(advSql).toContain(
        'ts_rank(to_tsvector(\'simple\', public.theo_unaccent("text")),',
      );
      // 3. to_tsquery recebe a query tsQ diretamente (já normalizada em JS por theoUnaccent)
      expect(advSql).toContain("to_tsquery('simple', ");
      expect(advSql).not.toContain(
        "to_tsquery('simple', public.theo_unaccent(",
      );
    });

    it('advancedSearch com termos hebraicos ligados por maqaf gera to_tsquery seguro sem erro de sintaxe', async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          id: 'v_adv_heb',
          bookId: 1,
          chapter: 1,
          verse: 1,
          translation: 'WLC',
          text: 'בְּרֵאשִׁ֖ית בָּרָ֣א אֱלֹהִ֑ים אֵ֥ת הַשָּׁמַ֖יִם וְאֵ֥ת הָאָֽרֶץ׃',
          rank: 0.95,
        },
      ]);

      const { hits } = await service.advancedSearch(
        'book:Genesis אֶת־הָאָרֶץ OR שמים',
        {
          translation: 'WLC',
        },
      );
      expect(hits).toHaveLength(1);

      const advCall = prisma.$queryRaw.mock.calls[0];
      const advSql = sqlOf(advCall);
      expect(advSql).toContain(
        'to_tsvector(\'simple\', public.theo_unaccent("text")) @@',
      );
      expect(advSql).toContain("to_tsquery('simple', ");
    });

    it('regressão de controle em inglês: preserva termos ASCII em keywordSearch e advancedSearch', async () => {
      embeddings.createEmbedding.mockResolvedValue(new Array(768).fill(0.1));
      prisma.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('plainto_tsquery')) {
          return Promise.resolve([
            {
              id: 'v_kjv_1',
              bookId: 45,
              chapter: 1,
              verse: 7,
              translation: 'KJV',
              text: 'Grace to you and peace...',
              rank: 0.88,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const hits = await service.hybridSearchVerses('grace and peace', {
        translation: 'KJV',
      });
      expect(hits).toHaveLength(1);

      const kwCall = prisma.$queryRaw.mock.calls.find((call: any) => {
        const sql = sqlOf(call);
        return sql.includes('plainto_tsquery');
      });
      const kwSql = sqlOf(kwCall);
      expect(kwSql).toContain(
        "to_tsvector('simple', public.theo_unaccent(text))",
      );
      expect(kwSql).toContain(
        "plainto_tsquery('simple', public.theo_unaccent(",
      );
    });
  });
});
