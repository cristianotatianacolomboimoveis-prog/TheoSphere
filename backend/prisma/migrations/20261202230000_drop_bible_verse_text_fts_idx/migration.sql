-- Etapa 10: remove o índice FTS antigo (sem normalização de acentos).
-- Substituído por "BibleVerse_text_fts_norm_idx" (20261117221000). Em produção
-- o índice já foi apagado com DROP INDEX CONCURRENTLY por
-- scripts/limpeza-pos-etapa-9.ts; aqui a migração só evita que um banco novo
-- fique com o índice criado em 20260507171358_hybrid_search_indexes.
DROP INDEX IF EXISTS "BibleVerse_text_fts_idx";
