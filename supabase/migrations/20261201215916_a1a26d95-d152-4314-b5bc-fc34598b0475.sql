ALTER TABLE public.autosend_templates ADD COLUMN IF NOT EXISTS require_verified_agency boolean NOT NULL DEFAULT false;
UPDATE public.autosend_templates SET require_verified_agency = true WHERE kind = 'c_a1ed94ab';

CREATE TABLE public.company_agency_checks (
  domain text PRIMARY KEY,
  empresa text,
  classification text NOT NULL DEFAULT 'pendiente',
  source_url text,
  evidence text,
  method text NOT NULL DEFAULT 'sitio_oficial',
  manual boolean NOT NULL DEFAULT false,
  checked_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_agency_checks TO authenticated;
GRANT ALL ON public.company_agency_checks TO service_role;
ALTER TABLE public.company_agency_checks ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ccp owner session" ON public.company_agency_checks FOR ALL TO authenticated USING (private.is_ccp_owner()) WITH CHECK (private.is_ccp_owner());

CREATE OR REPLACE FUNCTION public.company_agency_checks_validate() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.classification NOT IN ('agencia','no_agencia','pendiente') THEN RAISE EXCEPTION 'clasificación inválida'; END IF;
  NEW.domain := lower(trim(NEW.domain));
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER company_agency_checks_validate BEFORE INSERT OR UPDATE ON public.company_agency_checks FOR EACH ROW EXECUTE FUNCTION public.company_agency_checks_validate();