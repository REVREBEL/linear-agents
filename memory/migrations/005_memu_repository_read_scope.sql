-- Forward upgrade from the original issue-scoped 002/003.
-- Preserve historical rows and disable legacy logins; no inferred reattribution.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
SET LOCAL search_path=pg_catalog;
DO $$ BEGIN
 IF current_database() NOT IN ('agent_memory','abr59_m12') OR session_user<>current_user
 OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolsuper)
 OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
 AND pid<>pg_backend_pid() AND backend_type='client backend')
 THEN RAISE EXCEPTION 'operator migration target or active sessions refused'; END IF;
END $$;
LOCK TABLE bridge_memory_auth.scope_login,memu.recall_files,memu.recall_file_segments IN ACCESS EXCLUSIVE MODE;
DO $$ DECLARE r record; BEGIN
 FOR r IN SELECT login_name FROM bridge_memory_auth.scope_login LOOP
   EXECUTE format('ALTER ROLE %I NOLOGIN',r.login_name);
 END LOOP;
END $$;
-- Old mappings are retained separately for audited historical recovery.
CREATE TABLE bridge_memory_auth.legacy_scope_login AS TABLE bridge_memory_auth.scope_login;
REVOKE ALL ON bridge_memory_auth.legacy_scope_login FROM PUBLIC;
DELETE FROM bridge_memory_auth.scope_login;
ALTER TABLE bridge_memory_auth.scope_login ALTER COLUMN agent_id DROP NOT NULL;
ALTER TABLE bridge_memory_auth.scope_login ADD CHECK ((kind='reader' AND agent_id IS NULL) OR (kind='writer' AND agent_id IS NOT NULL));
ALTER TABLE bridge_memory_auth.scope_login ADD UNIQUE NULLS NOT DISTINCT(user_id,agent_id,kind);
CREATE OR REPLACE FUNCTION bridge_memory_auth.matches_scope(u text,a text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$ SELECT EXISTS(SELECT 1 FROM bridge_memory_auth.scope_login m
 WHERE m.login_name=session_user AND m.user_id=u AND m.agent_id=a AND m.kind='writer') $$;
REVOKE ALL ON FUNCTION bridge_memory_auth.matches_scope(text,text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION bridge_memory_auth.matches_read_scope(u text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$ SELECT EXISTS(SELECT 1 FROM bridge_memory_auth.scope_login m
 WHERE m.login_name=session_user AND m.user_id=u) $$;
REVOKE ALL ON FUNCTION bridge_memory_auth.matches_read_scope(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bridge_memory_auth.matches_read_scope(text) TO bridge_memory_reader,bridge_memory_writer;
ALTER POLICY bridge_file_select ON memu.recall_files TO bridge_memory_reader,bridge_memory_writer
 USING (track='memory' AND name ~ '^bridge-[0-9a-f]{64}$' AND bridge_memory_auth.matches_read_scope(user_id));
ALTER POLICY bridge_segment_select ON memu.recall_file_segments TO bridge_memory_reader,bridge_memory_writer
 USING (track='memory' AND bridge_memory_auth.matches_read_scope(user_id)
 AND EXISTS (SELECT 1 FROM memu.recall_files f WHERE f.id=recall_file_id
 AND f.user_id=recall_file_segments.user_id AND f.agent_id=recall_file_segments.agent_id AND f.track=recall_file_segments.track));
COMMIT;
