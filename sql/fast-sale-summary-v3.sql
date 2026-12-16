begin;
-- Report-only source. Match the two location checks of grouped_source_v2,
-- including the historical customer-location fallback. No stock or ledger writes.
create or replace function private.bb_daily_sale_fast_rows_v3()
returns table(invoice_id text,invoice_no text,sale_date date,salesman text,location_code text,batch_id text,batch_date date,batch_salesman text,batch_location text,currency text,grand_total numeric,outstanding numeric,exchange_rate numeric)
language sql stable security invoker set search_path='' as $$
 with raw as materialized (
 select i.invoice_id,i.invoice_no,i.invoice_date,trim(coalesce(i.salesperson_name_snapshot,'')) salesman,
 coalesce(i.location_code,c.location_code,'') effective_location,i.location_code original_location,
 coalesce(nullif(i.batch_id,''),nullif(i.batch_number,''),'') batch_id,
 upper(coalesce(i.currency,'USD')) currency,coalesce(i.grand_total,0) grand_total,coalesce(i.outstanding,0) outstanding,coalesce(i.exchange_rate,1) exchange_rate
 from public.invoices i left join public.customers c on c.customer_id=i.customer_id
 where i.invoice_id not like 'AR-MIG-%' and public.bb_invoice_customer_keyword_match(i.customer_name_snapshot,'')
 ), allowed as materialized (
 select original_location,effective_location,public.bb_has_location_access(original_location) and public.bb_has_location_access(effective_location) permitted
 from (select distinct original_location,effective_location from raw) s
 )
 select r.invoice_id,r.invoice_no,r.invoice_date,r.salesman,trim(r.effective_location),r.batch_id,b.batch_date,
 b.salesman_name_snapshot,b.location_code,r.currency,r.grand_total,r.outstanding,r.exchange_rate
 from raw r join allowed a on a.original_location is not distinct from r.original_location and a.effective_location=r.effective_location
 left join public.stock_batches b on b.batch_id=r.batch_id
 where a.permitted
$$;
revoke all on function private.bb_daily_sale_fast_rows_v3() from public,anon,authenticated;

create or replace function public.bb_daily_sale_fast_summary_v3()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb; locs jsonb;
begin
 if auth.uid() is null or not public.bb_is_active_user() or not public.bb_has_module_access('daily_sale_summary','view') then raise exception 'Daily Sale Summary access denied'; end if;
 with src as materialized (
 select r.*,case when batch_id<>'' then 'batch' else 'direct' end mode,
 case when batch_id<>'' then batch_id else jsonb_build_array(sale_date,salesman,location_code)::text end group_id
 from private.bb_daily_sale_fast_rows_v3() r
 ), per_day as (
 select mode,group_id,sale_date,salesman,location_code,
 count(*) filter(where currency='KHR') khr_count,
 count(*) filter(where currency='KHR' and exchange_rate<=0) bad_rate,
 coalesce(sum(grand_total) filter(where currency='KHR'),0) khr_total,
 avg(exchange_rate) filter(where currency='KHR') avg_rate
 from src group by mode,group_id,sale_date,salesman,location_code
 ), conversion as (
 select mode,group_id,coalesce(sum(case when khr_count>0 and bad_rate=0 and avg_rate>0 then khr_total/avg_rate else 0 end),0) converted,
 bool_and(bad_rate=0) rate_complete,max(avg_rate) direct_rate
 from per_day group by mode,group_id
 ), totals as (
 select mode,group_id,min(batch_id) batch_id,min(batch_date) batch_date,min(sale_date) first_date,max(sale_date) last_date,
 (array_agg(salesman order by sale_date desc,invoice_no desc,invoice_id))[1] raw_salesman,
 (array_agg(location_code order by sale_date desc,invoice_no desc,invoice_id))[1] raw_location,
 max(batch_salesman) batch_salesman,max(batch_location) batch_location,
 count(*) n,coalesce(sum(grand_total) filter(where currency<>'KHR'),0) usd,
 coalesce(sum(grand_total) filter(where currency='KHR'),0) khr,
 coalesce(sum(outstanding) filter(where currency<>'KHR'),0) recv_usd,
 coalesce(sum(outstanding) filter(where currency='KHR'),0) recv_khr,
 avg(exchange_rate) filter(where currency='KHR' and exchange_rate>0) positive_rate,
 (array_agg(invoice_no order by case when invoice_no ~ '^INV-[0-9]+$' then substring(invoice_no from '[0-9]+$')::numeric end nulls last,sale_date desc,invoice_no desc,invoice_id))[1] first_no,
 (array_agg(invoice_no order by case when invoice_no ~ '^INV-[0-9]+$' then substring(invoice_no from '[0-9]+$')::numeric end desc nulls first,sale_date asc,invoice_no asc,invoice_id desc))[1] last_no
 from src group by mode,group_id
 ), report as (
 select t.*,c.rate_complete,c.converted,
 case when t.mode='batch' and c.rate_complete and c.converted<>0 then t.khr/c.converted else coalesce(t.positive_rate,0) end effective_rate
 from totals t join conversion c using(mode,group_id)
 ), objects as (
 select mode,jsonb_build_object('batchId',batch_id,'saleDate',case when mode='batch' then coalesce(batch_date::text,'') else first_date::text end,
 'firstDate',first_date::text,'lastDate',last_date::text,
 'salesman',coalesce(nullif(trim(coalesce(nullif(batch_salesman,''),raw_salesman)),''),'-'),
 'locationCode',coalesce(nullif(trim(coalesce(nullif(batch_location,''),raw_location)),''),'-'),
 'rawSalesman',raw_salesman,'rawLocation',raw_location,'invoiceCount',n,
 'invoiceRange',case when first_no=last_no then first_no else first_no||' → '||last_no end,
 'totalUSD',usd,'totalKHR',khr,'recvUSD',recv_usd,'recvKHR',recv_khr,
 'avgRate',effective_rate,'rateComplete',rate_complete,'dailySaleUSD',case when rate_complete then usd+converted else null end) obj,n
 from report
 )
 select jsonb_build_object('success',true,'sourceVersion',3,'invoiceCount',coalesce(sum(n),0),
 'batch',coalesce(jsonb_agg(obj) filter(where mode='batch'),'[]'::jsonb),
 'direct',coalesce(jsonb_agg(obj) filter(where mode='direct'),'[]'::jsonb)) into result from objects;
 begin locs:=public.bb_current_access_profile()->'locations'; exception when others then locs:='[]'::jsonb; end;
 return result||jsonb_build_object('locations',coalesce(locs,'[]'::jsonb));
end; $$;
revoke all on function public.bb_daily_sale_fast_summary_v3() from public,anon;
grant execute on function public.bb_daily_sale_fast_summary_v3() to authenticated;

create or replace function public.bb_daily_sale_fast_detail_v3(p_mode text,p_batch_id text default '',p_sale_date date default null,p_salesman text default '',p_location text default '')
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare ids text[]; rates jsonb; d jsonb; enriched jsonb;
begin
 if auth.uid() is null or not public.bb_is_active_user() or not public.bb_has_module_access('daily_sale_summary','view') then raise exception 'Daily Sale Summary access denied'; end if;
 if p_mode not in ('batch','direct') or (p_mode='batch' and coalesce(p_batch_id,'')='') or (p_mode='direct' and p_sale_date is null) then raise exception 'Invalid report selection';end if;
 select array_agg(invoice_id),coalesce(jsonb_object_agg(invoice_id,jsonb_build_object('exchangeRate',exchange_rate,'batchId',batch_id,'batchDate',batch_date,'batchSalesman',batch_salesman,'batchLocationCode',batch_location)),'{}'::jsonb)
 into ids,rates from private.bb_daily_sale_fast_rows_v3()
 where (p_mode='batch' and batch_id=p_batch_id) or (p_mode='direct' and batch_id='' and sale_date=p_sale_date and salesman=p_salesman and location_code=p_location);
 d:=public.bb_daily_sale_items(coalesce(ids,array[]::text[]));
 select coalesce(jsonb_agg(x||(rates->(x->>'invoiceId'))),'[]'::jsonb) into enriched from jsonb_array_elements(coalesce(d->'invoices','[]'::jsonb)) x;
 return jsonb_set(d,'{invoices}',enriched,true);
end; $$;
revoke all on function public.bb_daily_sale_fast_detail_v3(text,text,date,text,text) from public,anon;
grant execute on function public.bb_daily_sale_fast_detail_v3(text,text,date,text,text) to authenticated;
commit;
