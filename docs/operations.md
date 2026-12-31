# Vector index operations

Keep `SEARCH_HNSW_MIN_DOCUMENTS=0` for exact search while validating index builds and recall quality. The default migrations do not build approximate indexes. Creating them adds storage and write costs even when approximate reads are disabled.

Check `SELECT extversion FROM pg_extension WHERE extname = 'vector';` in the application database. With pgvector 0.8 or newer, build only the indexes for the dimensions you serve. Run each statement separately with autocommit enabled, outside a transaction. Allow disk space for the indexes and monitor `pg_stat_progress_create_index`.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS memory_embeddings_cosine_512 ON memory_embeddings USING hnsw ((embedding::vector(512)) vector_cosine_ops) WHERE dims = 512 AND vector_dims(embedding) = 512;
CREATE INDEX CONCURRENTLY IF NOT EXISTS memory_embeddings_cosine_1024 ON memory_embeddings USING hnsw ((embedding::vector(1024)) vector_cosine_ops) WHERE dims = 1024 AND vector_dims(embedding) = 1024;
CREATE INDEX CONCURRENTLY IF NOT EXISTS memory_embeddings_cosine_1536 ON memory_embeddings USING hnsw ((embedding::vector(1536)) vector_cosine_ops) WHERE dims = 1536 AND vector_dims(embedding) = 1536;
```

Verify that the selected definitions match and both flags are true.

```sql
SELECT indexrelid::regclass, indisready, indisvalid, pg_get_indexdef(indexrelid)
FROM pg_index
WHERE indrelid = 'memory_embeddings'::regclass
  AND indexrelid IN (to_regclass('memory_embeddings_cosine_512'),
                     to_regclass('memory_embeddings_cosine_1024'),
                     to_regclass('memory_embeddings_cosine_1536'));
```

An interrupted concurrent build can leave an invalid index. `IF NOT EXISTS` skips it. Confirm no build is running, drop only the failed index with `DROP INDEX CONCURRENTLY` outside a transaction, then repeat its build and verify again. Before opting in, compare filtered recall against exact results on representative data. Set the threshold back to zero and restart the server to revert to exact search.

## Optional half-precision candidate index

For pgvector 0.8 or newer, compare the [filtered recall measurements](benchmarks/recall-520.md) with a representative sample of your own embeddings. Check that your model produces finite, nonzero vectors whose components fit half precision. An out-of-range stored component can fail the index build or a later write. The index adds write and storage costs even when reads are disabled. Use a disposable database first.

For a 512-dimensional model the optional index is

```sql
CREATE INDEX CONCURRENTLY memory_embeddings_half_cosine_512
ON memory_embeddings USING hnsw ((embedding::halfvec(512)) halfvec_cosine_ops)
WHERE dims = 512 AND vector_dims(embedding) = 512;
```

For 1024 or 1536 dimensions replace every occurrence of 512, including the index name. Verify readiness and validity as above with the corresponding index name. Inspect the query plan and compare top-ten overlap and p95 before enabling reads. Without a matching index the cast can make reads slower. Enable both `SEARCH_HNSW_HALFVEC=true` and a positive `SEARCH_HNSW_MIN_DOCUMENTS` only after validation. Eligible searches request twice the normal candidate depth and rescore using the original vectors. A short page retries exactly. A full page can still miss neighbors. No table conversion or automatic index build is involved.

Set the threshold to zero and restart for exact reads. To remove the index cost, separately drop the optional index concurrently after verifying the rollback.
