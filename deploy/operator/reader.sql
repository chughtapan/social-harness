-- Run as the database owner after sharness creates its tables.
\set ON_ERROR_STOP on
\getenv password OPERATOR_READER_PASSWORD
BEGIN;
SELECT format('CREATE ROLE sharness_reader LOGIN PASSWORD %L', :'password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'sharness_reader')
\gexec
GRANT SELECT ON public.events TO sharness_reader;
SELECT 'GRANT SELECT ON public.sharness_revisions TO sharness_reader'
WHERE to_regclass('public.sharness_revisions') IS NOT NULL
\gexec
COMMIT;
