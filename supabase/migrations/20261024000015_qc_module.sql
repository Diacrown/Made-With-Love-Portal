-- QC module (field app). QC specialists inspect jobs at stage "QC" (qc_ready), record pass/fail against a
-- checklist, weigh the piece and attach photos. The mobile app may be offline, so submission is idempotent:
-- every inspection carries a client-generated id (client_id) and re-sending it returns the stored row.
--
-- A pass records the qc_passed milestone (which unlocks "QC passed -> Ready to ship"); a fail removes it.
-- QC still does not move jobs between stages: the back office does that.

-- ---------------------------------------------------------------- permission
insert into public.permissions (code, description) values
  ('qc.inspect', 'Record QC inspections (checklist, weight, photos) for jobs at the QC stage')
on conflict (code) do nothing;

insert into public.role_permissions (role_id, permission_id)
select r.id, p.id from public.roles r join public.permissions p on p.code = 'qc.inspect'
where r.code in ('admin', 'office_admin', 'back_office', 'qc')
on conflict do nothing;

-- ---------------------------------------------------------------- checklist (data, admin editable)
create table public.qc_checklist_items (
  code       text primary key,
  label      text not null check (length(label) <= 120),
  sort_order integer not null default 0,
  is_active  boolean not null default true
);
insert into public.qc_checklist_items (code, label, sort_order) values
  ('matches_spec',   'Matches the approved CAD / specification', 10),
  ('metal_stamp',    'Metal stamp / hallmark correct and legible', 20),
  ('finish',         'Polish and finish clean, no scratches or pits', 30),
  ('stones_secure',  'Stones secure, none loose or chipped', 40),
  ('stone_match',    'Stone count, type and colour match the spec', 50),
  ('size',           'Size / dimensions within tolerance', 60),
  ('engraving',      'Engraving / stamping as ordered (if any)', 70),
  ('findings',       'Clasp, hinge and findings work correctly', 80);

alter table public.qc_checklist_items enable row level security;
create policy qc_items_read on public.qc_checklist_items for select to authenticated using (true);
create policy qc_items_admin on public.qc_checklist_items for all to authenticated
  using (private.has_perm(null::smallint, 'admin.manage'))
  with check (private.has_perm(null::smallint, 'admin.manage'));
grant select, insert, update, delete on public.qc_checklist_items to authenticated;
grant select, insert, update, delete on public.qc_checklist_items to service_role;

-- ---------------------------------------------------------------- inspections
create table public.qc_inspections (
  id            bigint generated always as identity primary key,
  client_id     uuid not null unique,                         -- made on the device; makes re-sending safe
  job_id        bigint not null references public.jobs (id) on delete cascade,
  result        text not null check (result in ('pass', 'fail')),
  checklist     jsonb not null default '[]',                  -- snapshot: [{code,label,ok}]
  weight_g      numeric(10, 3) check (weight_g >= 0),
  notes         text check (length(notes) <= 1000),
  inspected_by  uuid not null default auth.uid(),
  inspected_at  timestamptz not null default now(),           -- device clock, when the inspection was done
  created_at    timestamptz not null default now()            -- when it reached the server
);
create index qc_inspections_job_idx on public.qc_inspections (job_id, inspected_at desc);

alter table public.qc_inspections enable row level security;
create policy qc_inspections_read on public.qc_inspections for select to authenticated using (private.can_read_job(job_id));
-- No insert/update/delete policies: inspections are written only by submit_qc_inspection (kept as a record).
grant select on public.qc_inspections to authenticated;
grant select, insert, update, delete on public.qc_inspections to service_role;

create trigger audit_qc_inspections after insert or update or delete on public.qc_inspections
  for each row execute function private.audit('job_id');

-- Photos are ordinary job files of kind 'qc', linked to the inspection.
alter table public.job_files
  add column qc_inspection_id bigint references public.qc_inspections (id) on delete set null;
create index job_files_qc_idx on public.job_files (qc_inspection_id) where qc_inspection_id is not null;

-- QC specialists attach photos with qc.inspect (they no longer need job.update for that).
create function private.can_qc_job(p_job bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.jobs j where j.id = p_job and private.has_perm(j.back_office_id, 'qc.inspect'));
$$;
grant execute on function private.can_qc_job(bigint) to authenticated;

drop policy job_files_insert on public.job_files;
create policy job_files_insert on public.job_files for insert to authenticated
  with check (uploaded_by = (select auth.uid())
              and (cad_version_id is null or private.cad_job(cad_version_id) = job_id)
              and (qc_inspection_id is null
                   or exists (select 1 from public.qc_inspections i where i.id = qc_inspection_id and i.job_id = job_files.job_id))
              and (private.can_write_job(job_id)
                   or (cad_version_id is not null and kind in ('cad', 'render') and private.cad_editable(cad_version_id))
                   or (qc_inspection_id is not null and kind = 'qc' and private.can_qc_job(job_id))));

drop policy job_files_storage_insert on storage.objects;
create policy job_files_storage_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'job-files'
              and (private.can_write_job(private.job_id_from_path(name))
                   or private.can_upload_cad(private.job_id_from_path(name))
                   or private.can_qc_job(private.job_id_from_path(name))));

-- ---------------------------------------------------------------- submit (idempotent)
create function public.submit_qc_inspection(
  p_client_id uuid, p_job bigint, p_result text, p_checklist jsonb,
  p_weight_g numeric, p_notes text, p_inspected_at timestamptz)
returns public.qc_inspections
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs;
  i public.qc_inspections;
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'Not signed in'; end if;

  -- Already received (a retry after a lost response): return what was stored.
  select * into i from public.qc_inspections where client_id = p_client_id;
  if found then
    if i.inspected_by <> v_uid then raise exception 'Inspection id already used'; end if;
    return i;
  end if;

  select * into j from public.jobs where id = p_job for update;
  if not found or not private.can_read_job(p_job) then raise exception 'Job not found'; end if;
  if not private.has_perm(j.back_office_id, 'qc.inspect') then
    raise exception 'You are not allowed to record QC inspections for this job';
  end if;
  if (select code from public.job_stages where id = j.stage_id) <> 'qc_ready' then
    raise exception 'This job is no longer at the QC stage';
  end if;
  if p_result not in ('pass', 'fail') then raise exception 'Result must be pass or fail'; end if;
  if jsonb_typeof(coalesce(p_checklist, '[]')) <> 'array' then raise exception 'Checklist must be a list'; end if;
  if p_result = 'pass' and exists (
       select 1 from jsonb_array_elements(coalesce(p_checklist, '[]')) e where (e ->> 'ok') is distinct from 'true') then
    raise exception 'A pass needs every checklist item ticked';
  end if;
  if p_result = 'fail' and coalesce(length(trim(p_notes)), 0) = 0 then
    raise exception 'Say what failed (notes) before recording a fail';
  end if;

  insert into public.qc_inspections (client_id, job_id, result, checklist, weight_g, notes, inspected_by, inspected_at)
  values (p_client_id, j.id, p_result, coalesce(p_checklist, '[]'), p_weight_g, nullif(trim(p_notes), ''), v_uid,
          least(coalesce(p_inspected_at, now()), now()))
  returning * into i;

  if p_result = 'pass' then
    insert into public.job_milestones (job_id, code, set_by) values (j.id, 'qc_passed', v_uid)
    on conflict (job_id, code) do nothing;
  else
    delete from public.job_milestones where job_id = j.id and code = 'qc_passed';
  end if;
  return i;
end $$;
revoke execute on function public.submit_qc_inspection(uuid, bigint, text, jsonb, numeric, text, timestamptz) from public, anon;
grant  execute on function public.submit_qc_inspection(uuid, bigint, text, jsonb, numeric, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------- realtime for the QC list
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'qc_inspections') then
    alter publication supabase_realtime add table public.qc_inspections;
  end if;
end $$;
