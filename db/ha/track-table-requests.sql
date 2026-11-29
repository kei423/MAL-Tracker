-- Called by the application's database clients for statements that target
-- tables defined in db/init.sql. The server log supplies the physical node.
-- Keep SQL text and parameter values out of the log event.
CREATE OR REPLACE FUNCTION tracker_log_table_request(operation text, table_name text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF operation NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'MERGE', 'CREATE', 'ALTER')
       OR table_name NOT IN ('users', 'anime', 'progress', 'sync_jobs', 'mal_accounts',
                             'transactions', 'mal_list_entries') THEN
        RETURN;
    END IF;
    RAISE LOG 'MAL_TABLE_REQUEST operation=% table=%', operation, table_name;
END;
$$;

-- Keep the two-argument overload for workers that have not yet been restarted.
CREATE OR REPLACE FUNCTION tracker_log_table_request(operation text, table_name text, purpose text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF operation NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'MERGE', 'CREATE', 'ALTER')
       OR table_name NOT IN ('users', 'anime', 'progress', 'sync_jobs', 'mal_accounts',
                             'transactions', 'mal_list_entries')
       OR purpose IS NULL OR purpose !~ '^[A-Za-z][A-Za-z ]{0,119}$' THEN
        RETURN;
    END IF;
    RAISE LOG 'MAL_TABLE_REQUEST operation=% table=% purpose=%', operation, table_name, purpose;
END;
$$;
