BEGIN;
SELECT plan(6);

DO $$
DECLARE
  local_org_id bigint;
  local_project_id bigint;
  local_project_name text := 'torg-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
BEGIN
  SELECT id INTO local_org_id FROM public.organization WHERE name = 'local' LIMIT 1;
  IF local_org_id IS NULL THEN
    RAISE EXCEPTION 'seed org "local" not found';
  END IF;

  SET LOCAL ROLE service_role;
  INSERT INTO public.project (organization_id, name)
  VALUES (local_org_id, local_project_name)
  RETURNING id INTO local_project_id;
  RESET ROLE;

  PERFORM set_config('test.local_org_id', local_org_id::text, false);
  PERFORM set_config('test.local_project_id', local_project_id::text, false);
  PERFORM set_config('test.local_project_name', local_project_name, false);
END $$;

CREATE OR REPLACE FUNCTION test_set_auth(user_email text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  uid uuid;
BEGIN
  RESET ROLE;
  SELECT id INTO uid FROM auth.users WHERE email = user_email;
  IF uid IS NULL THEN
    RAISE EXCEPTION 'seed user not found: %', user_email;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', uid::text, true);
  SET LOCAL ROLE authenticated;
END;
$$;

-- 1) Insider can mark org access
SELECT test_set_auth('insider@grida.co');
SELECT public.workspace_mark_org_access('local');
SELECT is(
  (SELECT organization_id FROM public.user_project_access_state WHERE user_id = auth.uid()),
  current_setting('test.local_org_id')::bigint,
  'workspace_mark_org_access sets organization_id'
);

-- 2) workspace_mark_access sets both organization_id and project_id
SELECT public.workspace_mark_access('local', current_setting('test.local_project_name'), NULL);
SELECT is(
  (SELECT project_id FROM public.user_project_access_state WHERE user_id = auth.uid()),
  current_setting('test.local_project_id')::bigint,
  'workspace_mark_access sets project_id'
);

-- 3) Calling workspace_mark_org_access clears stale project_id/document_id
SELECT public.workspace_mark_org_access('local');
SELECT is(
  (SELECT project_id FROM public.user_project_access_state WHERE user_id = auth.uid()),
  NULL::bigint,
  'workspace_mark_org_access clears project_id on org switch'
);

-- 4) Cross-tenant rejection: insider cannot mark acme org
SELECT throws_ok(
  $$SELECT public.workspace_mark_org_access('acme')$$,
  'Organization not found or access denied for acme',
  'Insider cannot mark access for another org'
);

-- 5) Non-member rejection: random user cannot mark local org
SELECT test_set_auth('random@example.com');
SELECT throws_ok(
  $$SELECT public.workspace_mark_org_access('local')$$,
  'Organization not found or access denied for local',
  'Non-member cannot mark org access'
);

-- 6) Anon cannot mark org access
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$SELECT public.workspace_mark_org_access('local')$$,
  'Organization not found or access denied for local',
  'Anon cannot mark org access'
);

SELECT * FROM finish();
ROLLBACK;
