-- Etapa 1 da reordenação por halfvec (AGENTS.md §3.1, diagnóstico de 2026-12-30):
-- O diagnóstico em produção mostrou que ~86,6% a 91,1% das leituras de disco no caso frio
-- vêm do TOAST de BibleVerse (vector(768) = 3.076 bytes, attstorage = 'e', tabela TOAST de 765 MB
-- contra shared_buffers de 224 MB no Supabase Nano).
-- Esta tabela armazena o vetor reduzido em halfvec(768) (1.544 bytes) com STORAGE PLAIN
-- (~1.616 bytes/linha, abaixo de ~2.000 bytes, sem TOAST) e sem índice vetorial adicional.
-- Nesta etapa, a tabela é criada vazia e mantida sincronizada apenas para novos INSERT/UPDATE.

SET lock_timeout = '5s';

CREATE TABLE "BibleVerseHalfEmbedding" (
  "id" TEXT PRIMARY KEY REFERENCES "BibleVerse"("id") ON DELETE CASCADE,
  "translation" TEXT NOT NULL,
  "embedding" halfvec(768) NOT NULL
);

ALTER TABLE "BibleVerseHalfEmbedding" ALTER COLUMN "embedding" SET STORAGE PLAIN;

CREATE OR REPLACE FUNCTION public.sync_bible_verse_half_embedding()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."embedding" IS NULL THEN
    DELETE FROM "BibleVerseHalfEmbedding" WHERE "id" = NEW."id";
  ELSE
    INSERT INTO "BibleVerseHalfEmbedding" ("id", "translation", "embedding")
    VALUES (NEW."id", NEW."translation", NEW."embedding"::halfvec(768))
    ON CONFLICT ("id") DO UPDATE
      SET "embedding" = EXCLUDED."embedding",
          "translation" = EXCLUDED."translation";
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "BibleVerse_sync_half_embedding_trg"
AFTER INSERT OR UPDATE OF "embedding" ON "BibleVerse"
FOR EACH ROW
EXECUTE FUNCTION public.sync_bible_verse_half_embedding();
