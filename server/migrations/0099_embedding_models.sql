-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Re-embedding must not evict the vector still serving queries. Existing
-- rows keep their model, timestamps and vectors. Stop old writers before
-- applying this migration: their single-column ON CONFLICT target retires.
ALTER TABLE memory_embeddings
    DROP CONSTRAINT memory_embeddings_pkey,
    ADD PRIMARY KEY (memory_id, model);
