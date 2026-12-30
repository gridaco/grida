-- Track last-accessed organization directly on user_project_access_state
-- so switching organizations updates "last organization" even before a
-- project or document is opened.

ALTER TABLE public.user_project_access_state
  ADD COLUMN IF NOT EXISTS organization_id bigint NULL REFERENCES public.organization(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS user_project_access_state_organization_id_idx
  ON public.user_project_access_state (organization_id);

UPDATE public.user_project_access_state s
SET organization_id = p.organization_id
FROM public.project p
WHERE s.project_id = p.id
  AND s.organization_id IS NULL;

CREATE OR REPLACE FUNCTION public.workspace_mark_access(
  p_organization_name text,
  p_project_name text,
  p_document_id uuid DEFAULT NULL
)
RETURNS void AS $$
DECLARE
  resolved_project_id bigint;
  resolved_organization_id bigint;
BEGIN
  SELECT p.id, p.organization_id INTO resolved_project_id, resolved_organization_id
  FROM public.project p
  JOIN public.organization o ON o.id = p.organization_id
  WHERE o.name = p_organization_name
    AND p.name = p_project_name
    AND public.rls_project(p.id)
  LIMIT 1;

  IF resolved_project_id IS NULL THEN
    RAISE EXCEPTION 'Project not found or access denied for %/%', p_organization_name, p_project_name;
  END IF;

  INSERT INTO public.user_project_access_state (user_id, organization_id, project_id, document_id, updated_at)
  VALUES (auth.uid(), resolved_organization_id, resolved_project_id, p_document_id, now())
  ON CONFLICT (user_id) DO UPDATE
  SET organization_id = EXCLUDED.organization_id,
      project_id = EXCLUDED.project_id,
      document_id = EXCLUDED.document_id,
      updated_at = now();
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION public.workspace_mark_org_access(
  p_organization_name text
)
RETURNS void AS $$
DECLARE
  resolved_organization_id bigint;
BEGIN
  SELECT o.id INTO resolved_organization_id
  FROM public.organization o
  WHERE o.name = p_organization_name
    AND public.rls_organization(o.id)
  LIMIT 1;

  IF resolved_organization_id IS NULL THEN
    RAISE EXCEPTION 'Organization not found or access denied for %', p_organization_name;
  END IF;

  INSERT INTO public.user_project_access_state (user_id, organization_id, project_id, document_id, updated_at)
  VALUES (auth.uid(), resolved_organization_id, NULL, NULL, now())
  ON CONFLICT (user_id) DO UPDATE
  SET organization_id = EXCLUDED.organization_id,
      project_id = NULL,
      document_id = NULL,
      updated_at = now();
END;
$$ LANGUAGE plpgsql VOLATILE;
