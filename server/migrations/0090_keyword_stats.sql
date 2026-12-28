-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- One document per distinct stem, plus an empty-key corpus row. Hashing
-- bounds the index key for long tokens. NULL projects use an empty bucket,
-- distinct from the digest of an empty project name.
CREATE TABLE memory_keyword_stats (
    tenant_id uuid NOT NULL,
    agent_id text NOT NULL,
    term bytea NOT NULL,
    project bytea NOT NULL,
    documents bigint NOT NULL,
    total_length bigint NOT NULL,
    PRIMARY KEY (tenant_id,agent_id,term,project)
);

CREATE FUNCTION memro_keyword_key(value text) RETURNS bytea
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT coalesce(sha256(convert_to(value,'UTF8')), ''::bytea)
$$;

-- Compute the indexed vector once per changed document. length(tsvector)
-- is the length used by keywordHits. A stopword-only note still counts.
CREATE FUNCTION memro_keyword_terms(content text)
RETURNS TABLE(term bytea, doc_length integer) LANGUAGE sql IMMUTABLE AS $$
    WITH doc AS MATERIALIZED (SELECT memro_tsv(content) AS v)
    SELECT ''::bytea, length(v) FROM doc
    UNION ALL
    SELECT memro_keyword_key(w), 0 FROM doc, unnest(tsvector_to_array(v)) w
$$;

-- Use transition relations so COPY and bulk deletes update each counter
-- once per statement. The fragments below are constants, never user SQL.
CREATE FUNCTION memro_adjust_keywords() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    changes text;
    empty_rows tid[];
BEGIN
    IF TG_OP = 'UPDATE' THEN
        changes := $query$
          SELECT d.* FROM old_rows o FULL JOIN new_rows n USING(id)
          CROSS JOIN LATERAL (VALUES
            (o.tenant_id,o.agent_id,o.project_id,o.content,o.metadata->>'action',-1),
            (n.tenant_id,n.agent_id,n.project_id,n.content,n.metadata->>'action', 1)
          ) d(tenant_id,agent_id,project_id,content,action,delta)
          WHERE d.agent_id IS NOT NULL AND
            (o.tenant_id,o.agent_id,o.project_id,o.content,o.metadata->>'action')
            IS DISTINCT FROM
            (n.tenant_id,n.agent_id,n.project_id,n.content,n.metadata->>'action')
        $query$;
    ELSE
        changes := 'SELECT tenant_id,agent_id,project_id,content,metadata->>''action'' AS action,'
            || CASE WHEN TG_OP='INSERT' THEN '1' ELSE '-1' END || ' AS delta FROM changed_rows';
    END IF;
    EXECUTE format($query$
        WITH changed AS (%s), applied AS (
            INSERT INTO memory_keyword_stats AS s
            SELECT tenant_id,agent_id,k.term,memro_keyword_key(project_id),
                   sum(delta),sum(delta*k.doc_length)
            FROM changed CROSS JOIN LATERAL memro_keyword_terms(content) k
            WHERE action IS NULL OR action NOT IN ('claim','release','intent','handoff')
            GROUP BY 1,2,3,4
            HAVING sum(delta)<>0 OR sum(delta*k.doc_length)<>0
            ORDER BY 1,2,3,4
            ON CONFLICT (tenant_id,agent_id,term,project) DO UPDATE SET
                documents=s.documents+excluded.documents,
                total_length=s.total_length+excluded.total_length
            RETURNING ctid,documents
        )
        SELECT array_agg(ctid) FROM applied WHERE documents=0
    $query$,changes) INTO empty_rows;
    -- Only rows just written and locked by this transaction can be removed.
    IF empty_rows IS NOT NULL THEN
        DELETE FROM memory_keyword_stats WHERE ctid=ANY(empty_rows);
    END IF;
    RETURN NULL;
END $$;

-- Install before backfill in the migration transaction to exclude concurrent
-- writes. Deploy in a maintenance window on a large populated database.
CREATE TRIGGER stats_memory_insert AFTER INSERT ON memories
REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_adjust_keywords();
CREATE TRIGGER stats_memory_delete AFTER DELETE ON memories
REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_adjust_keywords();
CREATE TRIGGER stats_memory_update AFTER UPDATE ON memories
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_adjust_keywords();

INSERT INTO memory_keyword_stats
SELECT m.tenant_id,m.agent_id,k.term,memro_keyword_key(m.project_id),count(*),sum(k.doc_length)
FROM memories m CROSS JOIN LATERAL memro_keyword_terms(m.content) k
WHERE m.metadata->>'action' IS NULL OR m.metadata->>'action' NOT IN ('claim','release','intent','handoff')
GROUP BY 1,2,3,4;
