import type { Db } from '../../server/db/index.ts';

// Disposable local PGlite only. Never imported by the hosted application.
export async function demoChart(db: Db, org: string) {
  await db.query(
    `  insert into public.book_accounts (organization_id,code,name,kind,examples) values
  ($1,'1200','Inventory','inventory',array['wholesale merchandise','stock for resale','resale inventory','raw materials']),
  ($1,'1300','Prepaid expenses','prepaid',array['prepaid insurance','advance rent','annual premium','prepaid subscription']),
  ($1,'1400','Recoverable input tax','tax','{}'),
  ($1,'1500','Equipment','asset',array['production machinery','industrial equipment','capital equipment','forklift','workstation server']),
  ($1,'2000','Accounts payable','payable','{}'),
  ($1,'6100','Office supplies','expense',array['copy paper','printer toner','stationery','office supplies','ink cartridge','envelopes','notebooks']),
  ($1,'6200','Software services','expense',array['cloud hosting','software subscription','saas license','software licenses','cloud storage']),
  ($1,'6300','Advertising','expense',array['social media strategy','advertising campaign','promotional banners','marketing','sponsored ads']),
  ($1,'6400','Utilities','expense',array['electricity','water utility','internet service','natural gas','broadband']),
  ($1,'6500','Freight','expense',array['delivery fee','courier','shipping','freight','postage']),
  ($1,'6600','Professional services','expense',array['consulting','legal fees','accounting services','audit fees','bookkeeping']);
`,
    [org],
  );
  await db.query("update book_accounts set tax_treatment='recoverable' where organization_id=$1 and kind='tax'", [org]);
  await db.query('update book_accounts set verified_at=now() where organization_id=$1', [org]);
}
