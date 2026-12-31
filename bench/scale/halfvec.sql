-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
-- Run with psql -X -f bench/scale/halfvec.sql on a disposable pgvector 0.8+ DB.
-- All objects created here are session-local. Index one representation at a time.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL hnsw.iterative_scan = relaxed_order;

SET LOCAL max_parallel_maintenance_workers = 0;
SELECT setseed(0.520);
-- Independent query and document noise around the same 31 topic centers.
-- Use -v uniform=1 for a deliberately unclustered stress case.
\if :{?uniform}
\set signal 0
\else
\set signal 1
\endif
CREATE TEMP TABLE centers AS
SELECT topic, ARRAY(SELECT (random()*2-1)::real FROM generate_series(1,512) WHERE topic>=0) AS center
FROM generate_series(0,30) topic;
CREATE TEMP TABLE corpus(id int PRIMARY KEY, owner_id int, project int, embedding vector);
INSERT INTO corpus
SELECT i, CASE WHEN i<=100 THEN 2 ELSE 1 END, i%2,
       ARRAY(SELECT (:signal*center[j]+0.8*(random()*2-1))::real FROM generate_series(1,512) j WHERE i>0)::vector
FROM generate_series(1,10000) i JOIN centers ON topic=i%31;
ANALYZE corpus;
CREATE TEMP TABLE probes AS
SELECT i, ARRAY(SELECT (:signal*center[j]+0.8*(random()*2-1))::real FROM generate_series(1,512) j WHERE i>0)::vector AS v
FROM generate_series(1,50) i JOIN centers ON topic=i%31;
CREATE TEMP TABLE truth AS
SELECT i, owner_id, v, ARRAY(SELECT id FROM corpus c WHERE c.owner_id=o.owner_id AND project=1
  ORDER BY (embedding <=> v)+0 LIMIT 10) AS ids
FROM probes CROSS JOIN (VALUES (1),(2)) o(owner_id);
CREATE TEMP TABLE samples(method text, owner_id int, hits int, ms float8, fallback boolean, bytes bigint);
CREATE FUNCTION pg_temp.measure(kind text, candidates int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  p record;
  got int[];
  started timestamptz;
  elapsed float8;
  short boolean;
  query_sql text;
  plan json;
BEGIN
  query_sql := format('WITH nearest AS MATERIALIZED (
      SELECT id,embedding FROM corpus WHERE owner_id=$1 AND project=1
      ORDER BY embedding::%1$I(512) <=> $2::%1$I(512) LIMIT %2$s
    ) SELECT ARRAY(SELECT id FROM nearest ORDER BY (embedding <=> $2)+0 LIMIT 10)',kind,candidates);
  -- Check the access path. A sequential scan is appropriate for the truth set only.
  EXECUTE 'EXPLAIN (FORMAT JSON) '||query_sql INTO plan USING 1,(SELECT v FROM probes LIMIT 1);
  IF plan::text NOT LIKE '%trial_hnsw%' THEN RAISE EXCEPTION 'Expected HNSW plan: %',plan; END IF;
  FOR p IN SELECT * FROM truth ORDER BY i,owner_id LOOP
    started := clock_timestamp();
    EXECUTE query_sql INTO got USING p.owner_id,p.v;
    short := cardinality(got)<10;
    IF short THEN
      SELECT ARRAY(SELECT id FROM corpus c WHERE c.owner_id=p.owner_id AND project=1
        ORDER BY (embedding <=> p.v)+0 LIMIT 10) INTO got;
    END IF;
    elapsed := extract(epoch FROM clock_timestamp()-started)*1000;
    INSERT INTO samples SELECT kind||'/'||candidates||' ef='||current_setting('hnsw.ef_search'),p.owner_id,
      (SELECT count(*) FROM unnest(got) x WHERE x=ANY(p.ids)),elapsed,short,pg_relation_size('trial_hnsw');
  END LOOP;
END $$;
CREATE INDEX trial_hnsw ON corpus USING hnsw ((embedding::vector(512)) vector_cosine_ops);
SET LOCAL hnsw.ef_search = 40;
SELECT pg_temp.measure('vector',10);
SET LOCAL hnsw.ef_search = 100;
SELECT pg_temp.measure('vector',10);
SET LOCAL hnsw.ef_search = 200;
SELECT pg_temp.measure('vector',10);
SET LOCAL hnsw.ef_search = 400;
SELECT pg_temp.measure('vector',10);
DROP INDEX trial_hnsw;
CREATE INDEX trial_hnsw ON corpus USING hnsw ((embedding::halfvec(512)) halfvec_cosine_ops);
SET LOCAL hnsw.ef_search = 40;
SELECT pg_temp.measure('halfvec',10);
SELECT pg_temp.measure('halfvec',20);
SET LOCAL hnsw.ef_search = 100;
SELECT pg_temp.measure('halfvec',10);
SELECT pg_temp.measure('halfvec',20);
SET LOCAL hnsw.ef_search = 200;
SELECT pg_temp.measure('halfvec',10);
SELECT pg_temp.measure('halfvec',20);
SET LOCAL hnsw.ef_search = 400;
SELECT pg_temp.measure('halfvec',10);
SELECT pg_temp.measure('halfvec',20);
SELECT pg_temp.measure('halfvec',40);
SELECT method,owner_id, count(*) probes, max(bytes) index_bytes, round(avg(hits)/10,4) recall_at_10,
  count(*) FILTER (WHERE fallback) fallbacks,
  percentile_disc(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY ms) AS ms_p50_p95_p99
FROM samples GROUP BY method,owner_id ORDER BY method,owner_id;
ROLLBACK;
