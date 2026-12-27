-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- A dimensionless vector cannot have a single HNSW index. The application
-- pins the dimension in each indexed query and still filters the model.
-- Operators with large live tables can prebuild these indexes CONCURRENTLY
-- outside the migration transaction using the same names and predicates.
DO $$
DECLARE
    version_parts int[];
    dimension int;
BEGIN
    SELECT string_to_array(substring(extversion FROM '^[0-9]+[.][0-9]+'), '.')::int[]
      INTO version_parts FROM pg_extension WHERE extname = 'vector';
    IF version_parts IS NULL OR version_parts < ARRAY[0,8] THEN
        RAISE NOTICE 'pgvector 0.8+ required for iterative HNSW scans, retaining exact search';
        RETURN;
    END IF;
    FOREACH dimension IN ARRAY ARRAY[512,1024,1536] LOOP
        EXECUTE format(
            'CREATE INDEX IF NOT EXISTS memory_embeddings_cosine_%s
             ON memory_embeddings USING hnsw ((embedding::vector(%s)) vector_cosine_ops)
             WHERE dims = %s AND vector_dims(embedding) = %s',
            dimension, dimension, dimension, dimension);
    END LOOP;
END $$;
