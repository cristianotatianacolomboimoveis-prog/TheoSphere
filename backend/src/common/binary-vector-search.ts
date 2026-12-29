import { Logger } from '@nestjs/common';

export type VectorQueryPath = 'single' | 'fallback';

export type BinaryVectorFallbackReason =
  | 'env_override'
  | 'zero_rows'
  | 'null_or_invalid'
  | 'ef_below_target';

export interface BinaryVectorExecutionResult<T> {
  rows: T[];
  path: VectorQueryPath;
  fallbackReason?: BinaryVectorFallbackReason;
}

const WARN_INTERVAL_MS = 60_000;

/**
 * Serializa um vetor numérico para o literal PostgreSQL `'[...]'` preservando
 * a precisão completa de float4 (32 bits do pgvector) com 9 dígitos significativos.
 * Valores não-finitos (NaN, Infinity, -Infinity) e -0 são normalizados para '0'.
 */
export function formatVectorLiteral(vector: readonly number[]): string {
  const parts = new Array<string>(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const n = vector[i];
    if (!Number.isFinite(n) || n === 0) {
      parts[i] = '0';
    } else {
      parts[i] = Number(Math.fround(n).toPrecision(9)).toString();
    }
  }
  return `[${parts.join(',')}]`;
}

/**
 * Executa a busca binária em duas fases tentando primeiro o caminho de 1 ida
 * ao banco (sem $transaction nem SET LOCAL), validando `ef_search_effective`
 * retornado pela própria consulta. Se o backend do pooler ainda estiver com
 * ef_search menor/nulo/inválido ou a consulta retornar 0 linhas (sem linha
 * para conferir), descarta o resultado e executa o fallback com $transaction
 * + SET LOCAL.
 *
 * Mantém contadores em memória por motivo e emite no máximo 1 warn por minuto.
 */
export class BinaryVectorPathExecutor {
  private readonly fallbackCounts: Record<BinaryVectorFallbackReason, number> =
    {
      env_override: 0,
      zero_rows: 0,
      null_or_invalid: 0,
      ef_below_target: 0,
    };
  private lastWarnAt = 0;

  constructor(private readonly logger: Logger) {}

  getFallbackCounts(): Readonly<Record<BinaryVectorFallbackReason, number>> {
    return { ...this.fallbackCounts };
  }

  private recordFallback(
    reason: BinaryVectorFallbackReason,
    detail: string,
  ): void {
    this.fallbackCounts[reason] += 1;
    const now = Date.now();
    if (now - this.lastWarnAt >= WARN_INTERVAL_MS) {
      this.lastWarnAt = now;
      this.logger.warn(
        `Fallback para $transaction + SET LOCAL hnsw.ef_search (${reason}: ${detail}; contadores=${JSON.stringify(this.fallbackCounts)})`,
      );
    }
  }

  async execute<T extends { ef_search_effective?: unknown }>(opts: {
    efSearch: number;
    envEfSearch?: string;
    runSingle: () => Promise<T[]>;
    runFallback: () => Promise<Omit<T, 'ef_search_effective'>[]>;
  }): Promise<BinaryVectorExecutionResult<Omit<T, 'ef_search_effective'>>> {
    const parsedEnvEf = Number.parseInt(opts.envEfSearch || '0', 10);
    if (Number.isFinite(parsedEnvEf) && parsedEnvEf > 200) {
      this.recordFallback(
        'env_override',
        `HNSW_EF_SEARCH=${parsedEnvEf} > 200`,
      );
      const rows = await opts.runFallback();
      return { rows, path: 'fallback', fallbackReason: 'env_override' };
    }

    const singleRows = await opts.runSingle();

    if (!singleRows || singleRows.length === 0) {
      // Sem linha não há como confirmar current_setting('hnsw.ef_search', true)
      this.recordFallback('zero_rows', `efSearch=${opts.efSearch}`);
      const rows = await opts.runFallback();
      return { rows, path: 'fallback', fallbackReason: 'zero_rows' };
    }

    const rawEf = singleRows[0]?.ef_search_effective;
    const trimmed =
      typeof rawEf === 'string' || typeof rawEf === 'number'
        ? String(rawEf).trim()
        : '';
    const effectiveEf = /^\d+$/.test(trimmed)
      ? Number.parseInt(trimmed, 10)
      : NaN;

    if (!Number.isFinite(effectiveEf)) {
      this.recordFallback(
        'null_or_invalid',
        `ef_search_effective=${trimmed || typeof rawEf}`,
      );
      const rows = await opts.runFallback();
      return { rows, path: 'fallback', fallbackReason: 'null_or_invalid' };
    }

    if (effectiveEf < opts.efSearch) {
      this.recordFallback(
        'ef_below_target',
        `ef_search_effective=${effectiveEf} < ${opts.efSearch}`,
      );
      const rows = await opts.runFallback();
      return { rows, path: 'fallback', fallbackReason: 'ef_below_target' };
    }

    // Remove a coluna auxiliar antes de devolver as linhas
    const cleanRows = singleRows.map((row) => {
      const { ef_search_effective: _ignored, ...rest } = row;
      return rest;
    });

    return { rows: cleanRows, path: 'single' };
  }
}
