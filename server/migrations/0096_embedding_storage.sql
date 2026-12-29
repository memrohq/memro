-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Keep typical 512-dimensional float32 embeddings inline on standard 8 KiB
-- pages. Larger vectors can still use TOAST. Existing rows are not rewritten.
-- Leave custom page sizes and operator-chosen storage settings alone.
DO $$
BEGIN
    IF current_setting('block_size')::int = 8192 AND NOT EXISTS (
        SELECT 1 FROM pg_class c, pg_options_to_table(c.reloptions) opt
        WHERE c.oid = 'memory_embeddings'::regclass
          AND opt.option_name = 'toast_tuple_target'
    ) THEN
        ALTER TABLE memory_embeddings SET (toast_tuple_target = 3000);
    END IF;
END
$$;
