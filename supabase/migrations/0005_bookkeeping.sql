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
  verified_at timestamptz,
  tax_treatment text check (tax_treatment is null or (kind='tax' and tax_treatment='recoverable')),
  active boolean not null default true,
  primary key (organization_id,code)
);
-- Chart provisioning and verification are separate operator actions.
create function public.book_reset_verification() returns trigger language plpgsql set search_path='' as $$
begin
  new.verified_at := null;
  return new;
end $$;
create trigger book_reverify before update of organization_id,code,name,kind,examples,active,tax_treatment
  on public.book_accounts for each row execute function public.book_reset_verification();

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
  destination text not null check (destination in ('csv','quickbooks','xero')),
  status text not null check (status in ('Reserved','Failed','Unknown','Exported')),
  request_id uuid not null default gen_random_uuid() unique,
  attempts integer not null default 1, binding text, csv_file text, receipt text, actor uuid not null,
  updated_at timestamptz not null default now(),
  primary key (organization_id,invoice_id),
  foreign key (organization_id,invoice_id) references public.book_entries(organization_id,invoice_id)
);
create table public.book_simulations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null, invoice_id uuid not null, revision integer not null,
  destination text not null check (destination in ('mock-quickbooks','mock-xero')),
  actor uuid not null, receipt text not null, created_at timestamptz not null default now(),
  foreign key (organization_id,invoice_id) references public.book_entries(organization_id,invoice_id)
);
-- Read through RLS. Only transaction-scoped server operations can write.
do $$
declare t text;
begin
  foreach t in array array['book_accounts','book_entries','book_approvers','book_exports','book_simulations'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public, anon, authenticated',t);
    execute format('grant select on public.%I to authenticated',t);
    execute format('create policy book_member_read on public.%I for select to authenticated using (public.current_role_in(organization_id) = ''reviewer'')',t);
  end loop;
end $$;

-- Only the senior-authorized server path may retrieve the saved artifact.
revoke select on public.book_exports from authenticated;
grant select (organization_id,invoice_id,destination,status,request_id,attempts,receipt,actor,updated_at)
  on public.book_exports to authenticated;
