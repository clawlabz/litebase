-- Describes a database so that a restored copy can be compared with it: rows per
-- table, owners, permissions, policies, functions, triggers, indexes, accounts.
-- Read only. Contains no data and no password hashes.
SET search_path = '';
WITH spaces AS (
  SELECT oid, nspname FROM pg_catalog.pg_namespace
  WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
), lines AS (
  SELECT pg_catalog.format('rows %I.%I %s', s.nspname, c.relname,
    (pg_catalog.xpath('/row/n/text()', pg_catalog.query_to_xml(
      pg_catalog.format('SELECT count(*) AS n FROM ONLY %I.%I', s.nspname, c.relname), false, true, '')))[1]) AS line
  FROM pg_catalog.pg_class c JOIN spaces s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p')
  UNION ALL
  SELECT pg_catalog.format('relation %s %I.%I owner=%s rls=%s,%s options=%s', c.relkind, s.nspname, c.relname,
    pg_catalog.pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.reloptions)
  FROM pg_catalog.pg_class c JOIN spaces s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  UNION ALL
  SELECT pg_catalog.format('column %I.%I %s %I %s notnull=%s default=%s', s.nspname, c.relname,
    pg_catalog.row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum), a.attname,
    pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid))
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN spaces s ON s.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  UNION ALL
  SELECT pg_catalog.format('view %I.%I %s', s.nspname, c.relname, pg_catalog.md5(pg_catalog.pg_get_viewdef(c.oid)))
  FROM pg_catalog.pg_class c JOIN spaces s ON s.oid = c.relnamespace WHERE c.relkind IN ('v', 'm')
  UNION ALL
  -- A missing list and a written-out list of the default permissions are the same.
  SELECT pg_catalog.format('grant %I.%I %s %s %s', s.nspname, c.relname, g.grantee::pg_catalog.regrole, g.privilege_type, g.is_grantable)
  FROM pg_catalog.pg_class c JOIN spaces s ON s.oid = c.relnamespace,
    pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault(CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END::"char", c.relowner))) g
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  UNION ALL
  SELECT pg_catalog.format('column grant %I.%I.%I %s %s', s.nspname, c.relname, a.attname, g.grantee::pg_catalog.regrole, g.privilege_type)
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN spaces s ON s.oid = c.relnamespace,
    pg_catalog.aclexplode(a.attacl) g WHERE NOT a.attisdropped
  UNION ALL
  SELECT pg_catalog.format('schema %I owner=%s', nspname, pg_catalog.pg_get_userbyid(nspowner))
  FROM pg_catalog.pg_namespace WHERE oid IN (SELECT oid FROM spaces)
  UNION ALL
  SELECT pg_catalog.format('schema grant %I %s %s', n.nspname, g.grantee::pg_catalog.regrole, g.privilege_type)
  FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) g
  WHERE n.oid IN (SELECT oid FROM spaces)
  UNION ALL
  SELECT pg_catalog.format('default grant %s %s %s %s %s', pg_catalog.pg_get_userbyid(d.defaclrole), d.defaclnamespace::pg_catalog.regnamespace,
    d.defaclobjtype, g.grantee::pg_catalog.regrole, g.privilege_type)
  FROM pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) g
  UNION ALL
  SELECT pg_catalog.format('policy %I.%I %I %s %s %s %s %s', schemaname, tablename, policyname, permissive, roles, cmd,
    pg_catalog.md5(COALESCE(qual, '')), pg_catalog.md5(COALESCE(with_check, ''))) FROM pg_catalog.pg_policies
  UNION ALL
  SELECT pg_catalog.format('function %s owner=%s %s', p.oid::pg_catalog.regprocedure, pg_catalog.pg_get_userbyid(p.proowner),
    CASE WHEN p.prokind <> 'a' THEN pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) END)
  FROM pg_catalog.pg_proc p JOIN spaces s ON s.oid = p.pronamespace
  UNION ALL
  SELECT pg_catalog.format('function grant %s %s %s', p.oid::pg_catalog.regprocedure, g.grantee::pg_catalog.regrole, g.privilege_type)
  FROM pg_catalog.pg_proc p JOIN spaces s ON s.oid = p.pronamespace,
    pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) g
  UNION ALL
  SELECT pg_catalog.format('trigger %s %s %s', t.tgrelid::pg_catalog.regclass, t.tgenabled, pg_catalog.pg_get_triggerdef(t.oid))
  FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN spaces s ON s.oid = c.relnamespace WHERE NOT t.tgisinternal
  UNION ALL
  SELECT pg_catalog.format('index %s', indexdef) FROM pg_catalog.pg_indexes WHERE schemaname IN (SELECT nspname FROM spaces)
  UNION ALL
  SELECT pg_catalog.format('constraint %s %I valid=%s %s', k.conrelid::pg_catalog.regclass, k.conname, k.convalidated, pg_catalog.pg_get_constraintdef(k.oid))
  FROM pg_catalog.pg_constraint k JOIN spaces s ON s.oid = k.connamespace WHERE k.conrelid <> 0 AND k.contype <> 'n'
  UNION ALL
  SELECT pg_catalog.format('type %s %s', t.oid::pg_catalog.regtype, pg_catalog.string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder))
  FROM pg_catalog.pg_type t JOIN spaces s ON s.oid = t.typnamespace JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid GROUP BY t.oid
  UNION ALL
  SELECT pg_catalog.format('extension %I %s', extname, extversion) FROM pg_catalog.pg_extension
  UNION ALL
  SELECT pg_catalog.format('database grant %s %s', g.grantee::pg_catalog.regrole, g.privilege_type)
  FROM pg_catalog.pg_database d, pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) g
  WHERE d.datname = pg_catalog.current_database()
  UNION ALL
  SELECT pg_catalog.format('account %s super=%s inherit=%s createrole=%s createdb=%s login=%s replication=%s bypassrls=%s password=%s settings=%s',
    r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls,
    r.rolpassword IS NOT NULL, (SELECT pg_catalog.array_agg(x ORDER BY x) FROM pg_catalog.pg_db_role_setting c, pg_catalog.unnest(c.setconfig) x
      WHERE c.setrole = r.oid AND c.setdatabase = 0))
  FROM pg_catalog.pg_authid r WHERE r.rolname !~ '^pg_'
  UNION ALL
  SELECT pg_catalog.format('member %s of %s admin=%s inherit=%s set=%s', m.member::pg_catalog.regrole, m.roleid::pg_catalog.regrole,
    m.admin_option, pg_catalog.to_jsonb(m) ->> 'inherit_option', pg_catalog.to_jsonb(m) ->> 'set_option')
  FROM pg_catalog.pg_auth_members m WHERE m.member::pg_catalog.regrole::text !~ '^pg_'
)
SELECT pg_catalog.replace(line, E'\n', ' ') FROM lines ORDER BY line COLLATE "C";
