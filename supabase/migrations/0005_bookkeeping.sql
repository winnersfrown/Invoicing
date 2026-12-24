-- Separate, opt-in approval capability. No changes to memberships or invoice policies.
create table public.book_approvers (
  organization_id uuid not null, user_id uuid not null,
  primary key (organization_id,user_id),
  foreign key (user_id,organization_id) references public.organization_memberships(user_id,organization_id) on delete cascade
);
create table public.book_accounts (
  organization_id uuid not null references public.organizations(id),
  code text not null check (code ~ '^[A-Za-z0-9][A-Za-z0-9.-]{0,29}$'),
  name text not null check (length(trim(name)) > 0),
  kind text not null check (kind in ('expense','inventory','prepaid','asset','tax','payable')),
  examples text[] not null default '{}',
  active boolean not null default true,
  primary key (organization_id,code)
);
-- Demo chart. Controlled provisioning can replace it with company-specific codes and examples.
create function public.book_seed(org uuid) returns void language sql set search_path = '' as $$
  insert into public.book_accounts (organization_id,code,name,kind,examples) values
  (org,'1200','Inventory','inventory',array['wholesale merchandise','stock for resale','resale inventory','raw materials']),
  (org,'1300','Prepaid expenses','prepaid',array['prepaid insurance','advance rent','annual premium','prepaid subscription']),
  (org,'1400','Input tax under review','tax','{}'),
  (org,'1500','Equipment','asset',array['production machinery','industrial equipment','capital equipment','forklift','workstation server']),
  (org,'2000','Accounts payable','payable','{}'),
  (org,'6100','Office supplies','expense',array['copy paper','printer toner','stationery','office supplies','ink cartridge','envelopes','notebooks']),
  (org,'6200','Software services','expense',array['cloud hosting','software subscription','saas license','software licenses','cloud storage']),
  (org,'6300','Advertising','expense',array['social media strategy','advertising campaign','promotional banners','marketing','sponsored ads']),
  (org,'6400','Utilities','expense',array['electricity','water utility','internet service','natural gas','broadband']),
  (org,'6500','Freight','expense',array['delivery fee','courier','shipping','freight','postage']),
  (org,'6600','Professional services','expense',array['consulting','legal fees','accounting services','audit fees','bookkeeping']);
$$;
revoke all on function public.book_seed(uuid) from public, anon, authenticated;
select public.book_seed(id) from public.organizations;
create function public.book_seed_new() returns trigger language plpgsql set search_path = '' as $$
begin
  perform public.book_seed(new.id);
  return new;
end $$;
revoke all on function public.book_seed_new() from public, anon, authenticated;
create trigger book_seed_new after insert on public.organizations for each row execute function public.book_seed_new();

create table public.book_entries (
  organization_id uuid not null, invoice_id uuid not null,
  revision integer not null check (revision > 0),
  status text not null check (status in ('Draft','Needs Review','Pending Approval','Approved','Rejected','Exported')),
  preparers uuid[] not null check (cardinality(preparers)>0),
  approved_by uuid, snapshot jsonb not null,
  business_key text, document_key text,
  updated_at timestamptz not null default now(),
  primary key (organization_id,invoice_id),
  foreign key (organization_id,invoice_id) references public.invoices(organization_id,id),
  check (approved_by is null or not (approved_by = any(preparers))),
  check ((status in ('Approved','Exported')) = (approved_by is not null)),
  check ((status in ('Approved','Exported')) = (business_key is not null and document_key is not null)),
  unique (organization_id,business_key), unique (organization_id,document_key)
);
create index book_recent on public.book_entries(organization_id,updated_at desc);
create table public.book_exports (
  organization_id uuid not null, invoice_id uuid not null,
  destination text not null check (destination in ('csv','mock-quickbooks','mock-xero','quickbooks','xero')),
  status text not null check (status in ('Reserved','Failed','Unknown','Exported')),
  request_id uuid not null default gen_random_uuid() unique,
  attempts integer not null default 1, binding text, receipt text, actor uuid not null,
  updated_at timestamptz not null default now(),
  primary key (organization_id,invoice_id),
  foreign key (organization_id,invoice_id) references public.book_entries(organization_id,invoice_id)
);
-- Read through RLS. Only transaction-scoped server operations can write.
do $$
declare t text;
begin
  foreach t in array array['book_accounts','book_entries','book_approvers','book_exports'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public, anon, authenticated',t);
    execute format('grant select on public.%I to authenticated',t);
    execute format('create policy book_member_read on public.%I for select to authenticated using (public.current_role_in(organization_id) = ''reviewer'')',t);
  end loop;
end $$;
