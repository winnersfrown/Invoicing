-- Rollback for production (no backup exists). Run only the section needed, only with approval.

-- 0005 rollback (reverse order of 0005)
begin;
drop policy workflow_audit_actor on public.audit_events;
drop policy workflow_resolution_actor on public.resolution_actions;
drop policy workflow_invoice_creator on public.invoices;
drop policy workflow_investigation_request on public.ai_investigations;
drop policy workflow_draft_actor on public.supplier_message_drafts;
alter policy suppliers_select on public.suppliers to authenticated;
alter policy suppliers_insert on public.suppliers to authenticated;
alter policy purchase_orders_select on public.purchase_orders to authenticated;
alter policy purchase_orders_insert on public.purchase_orders to authenticated;
alter policy purchase_order_line_items_select on public.purchase_order_line_items to authenticated;
alter policy purchase_order_line_items_insert on public.purchase_order_line_items to authenticated;
alter policy invoices_select on public.invoices to authenticated;
alter policy invoices_insert on public.invoices to authenticated;
alter policy invoices_update on public.invoices to authenticated;
alter policy invoice_line_items_select on public.invoice_line_items to authenticated;
alter policy invoice_line_items_insert on public.invoice_line_items to authenticated;
alter policy discrepancies_select on public.discrepancies to authenticated;
alter policy discrepancies_insert on public.discrepancies to authenticated;
alter policy discrepancies_update on public.discrepancies to authenticated;
alter policy ai_investigations_select on public.ai_investigations to authenticated;
alter policy ai_investigations_insert on public.ai_investigations to authenticated;
alter policy resolution_actions_select on public.resolution_actions to authenticated;
alter policy resolution_actions_insert on public.resolution_actions to authenticated;
alter policy supplier_message_drafts_select on public.supplier_message_drafts to authenticated;
alter policy supplier_message_drafts_insert on public.supplier_message_drafts to authenticated;
alter policy tool_calls_select on public.tool_calls to authenticated;
alter policy audit_events_select on public.audit_events to authenticated;
alter policy audit_events_insert on public.audit_events to authenticated;
alter policy invoice_po_unlinks_select on public.invoice_po_unlinks to authenticated;
alter policy organizations_select on public.organizations to authenticated;
revoke all on all tables in schema public from sorikano_workflow;
revoke all on function auth.uid(), public.current_role_in(uuid), sorikano_private.unlink_invoice_purchase_order(uuid, uuid, uuid) from sorikano_workflow;
revoke usage on schema public, auth, sorikano_private from sorikano_workflow;
drop role sorikano_workflow;
commit;

-- 0004 rollback (0004 converts no rows in production; only the constraint is removed)
-- alter table public.organization_memberships drop constraint organization_memberships_reviewer_only_check;
