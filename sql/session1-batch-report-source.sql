-- Read-only report metadata enrichment, retaining existing history permissions.
begin;
create or replace function public.bb_daily_sale_grouped_source_v2()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v jsonb; v_rows jsonb;
begin
 if auth.uid() is null or not public.bb_is_active_user() or not public.bb_has_module_access('daily_sale_summary','view') then raise exception 'Daily Sale Summary access denied'; end if;
 v:=public.bb_sales_history_list('','',null,null,'');
 select coalesce(jsonb_agg(j.x||jsonb_build_object('batchId',coalesce(nullif(i.batch_id,''),nullif(i.batch_number,''),''),'batchDate',b.batch_date,'batchSalesman',b.salesman_name_snapshot,'batchLocationCode',b.location_code) order by j.ord),'[]'::jsonb)
 into v_rows
 from jsonb_array_elements(coalesce(v->'invoices','[]'::jsonb)) with ordinality j(x,ord)
 join public.invoices i on i.invoice_id=j.x->>'invoiceId'
 left join public.stock_batches b on b.batch_id=coalesce(nullif(i.batch_id,''),nullif(i.batch_number,''))
 where public.bb_has_location_access(i.location_code);
 return jsonb_set(v,'{invoices}',v_rows,true);
end; $$;
revoke all on function public.bb_daily_sale_grouped_source_v2() from public,anon;
grant execute on function public.bb_daily_sale_grouped_source_v2() to authenticated;
commit;
