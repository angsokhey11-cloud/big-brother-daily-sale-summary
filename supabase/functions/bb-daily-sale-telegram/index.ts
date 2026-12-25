import { withSupabase } from "npm:@supabase/server@1.5.3";

type Img = { page?: number; data?: string; mime?: string };

function bytesFromBase64(base64: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sellDates(values:string[]){
 const ds=values.map(d=>String(d||"").slice(0,10)).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
 const show=(s:string)=>s.slice(8)+"-"+("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[Number(s.slice(5,7))-1])+"-"+s.slice(0,4);
 return ds.length?show(ds[0])+(ds[0]!==ds[ds.length-1]?" to "+show(ds[ds.length-1]):""):"Unavailable";
}
function usd(n:number){return "$"+Number(n).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2})}
function khr(n:number){return Number(n).toLocaleString("en-US",{maximumFractionDigits:0})+"៛"}
function titleEntity(caption:string){return JSON.stringify([{type:"bold",offset:0,length:caption.split("\n")[0].length}])}

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    const reply = (message: string, status = 400) =>
      Response.json({ success: false, message }, { status });

    if (req.method !== "POST") return reply("POST required", 405);

    const { data: profile, error: pe } = await ctx.supabase.rpc("bb_current_access_profile");
    if (pe || !profile?.user) return reply("Sign in required", 403);

    const b = await req.json().catch(() => ({}));
    const [{ data: canView }, { data: canLocation }] = await Promise.all([
      ctx.supabase.rpc("bb_has_module_access", {
        p_module_key: "daily_sale_summary",
        p_action: "view",
      }),
      ctx.supabase.rpc("bb_has_location_access", {
        p_location_code: String(b?.location_code || "").trim(),
      }),
    ]);

    const loc = String(b.location_code || "").trim();
    const saleDate = String(b.sale_date || "").trim();
    const salesman = String(b.salesman || "").trim();
    const invoiceRange = String(b.invoice_range || "").trim();
    const invoiceCount = Number(b.invoice_count || 0);
    const images: Img[] = Array.isArray(b.images) ? b.images : [];

    if (!canView) return reply("Daily Sale Summary access denied", 403);
    if (!loc || !canLocation) return reply("Location access denied", 403);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate)) return reply("Invalid sale date");
    if (!salesman || salesman.length > 120) return reply("Invalid salesman");
    if (!invoiceRange || invoiceRange.length > 160) return reply("Invalid invoice range");
    if (!Number.isFinite(invoiceCount) || invoiceCount < 1 || invoiceCount > 5000) return reply("Invalid invoice count");
    if (!images.length || images.length > 30) return reply("Invalid Telegram image count");

    for (const img of images) {
      const data = String(img?.data || "");
      if (!data || data.length > 12_000_000) return reply("A Telegram picture is too large");
      if (img?.mime && !["image/jpeg", "image/png"].includes(String(img.mime))) {
        return reply("Unsupported Telegram picture type");
      }
    }

    const db = ctx.supabaseAdmin;
    const { data: location } = await db
      .from("locations")
      .select("location_code,location_name")
      .eq("location_code", loc)
      .eq("active", true)
      .maybeSingle();

    if (!location) return reply("Unknown location", 404);

    // Use the same per-location destination and stock exclusion as closing receipts.
    const { data: routes, error: routeError } = await db
      .from("bb_location_telegram_routes")
      .select("location_code,notification_type,telegram_chat_id,telegram_thread_id,topic_label,active")
      .in("notification_type", ["DAILY_CASH_COLLECTION", "STOCK_ALLOCATION"]);
    if (routeError || !routes) return reply("Could not verify the Telegram destination. Please retry.", 503);
    type Route = {
      location_code: string; notification_type: string; active: boolean;
      telegram_chat_id: string | number; telegram_thread_id: string | number | null; topic_label: string | null;
    };
    const route = routes.find((r: Route) =>
      r.notification_type === "DAILY_CASH_COLLECTION" && r.location_code === loc && r.active);
    if (!route || !/^-[1-9]\d*$/.test(String(route.telegram_chat_id))) {
      return reply("Configure an active Daily Sale Cash Collection group in Telegram Manager for " + loc + ".", 404);
    }
    if (routes.some((r: Route) => r.notification_type === "STOCK_ALLOCATION" &&
        String(r.telegram_chat_id) === String(route.telegram_chat_id) &&
        String(r.telegram_thread_id || 0) === String(route.telegram_thread_id || 0))) {
      return reply("This topic is used for Stock Allocation. Choose a separate Daily Sale Cash Collection topic.", 409);
    }

    const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
    if (!token) return reply("Telegram bot not configured", 503);

    let caption =
      "📊 BIG BROTHER — DAILY SALE SUMMARY\n\n" +
      "Date: " + saleDate + "\n" +
      "Salesman: " + salesman + "\n" +
      "Location: " + location.location_name + " (" + loc + ")\n" +
      "Invoice Range: " + invoiceRange + "\n" +
      "Invoices: " + invoiceCount + "\n" +
      "Pictures: " + images.length;

    const report=b.report;
    const credit=report?.kind==="credit";
    if(report){
      const batch=String(report.batch||"");
      const {data:detail,error}=await ctx.supabase.rpc("bb_daily_sale_fast_detail_v3",{
        p_mode:batch?"batch":"direct",p_batch_id:batch,p_sale_date:batch?null:saleDate,
        p_salesman:String(report.rawSalesman||""),p_location:String(report.rawLocation||"")
      });
      const rows=detail?.invoices;
      if(error||!Array.isArray(rows)||!rows.length||!Array.isArray(report.snapshot)||rows.length!==report.snapshot.length)
        return reply("Refresh Daily Sale Summary before sending.",409);
      const snapshot=new Set(report.snapshot.map((x:unknown)=>JSON.stringify(x)));
      const dates:string[]=[];
      let dollars=0,riel=0,n=0;
      for(const i of rows){
        if(String((batch&&i.batchLocationCode)||i.locationCode||"").trim()!==loc||
           !snapshot.delete(JSON.stringify([i.invoiceId,i.invoiceDate,i.currency,i.grandTotal,i.outstanding,i.exchangeRate])))
          return reply("Report changed. Refresh before sending.",409);
        dates.push(i.invoiceDate);
        if(Number(i.outstanding)>0){
          n++;
          if(i.currency==="USD")dollars+=Math.round(Number(i.outstanding)*100);
          else if(i.currency==="KHR")riel+=Math.round(Number(i.outstanding));
          else return reply("Unsupported currency");
        }
      }
      if(credit&&!n)return reply("No outstanding credit invoices to report.");
      if(invoiceCount!==(credit?n:rows.length))return reply("Invoice count changed. Refresh before sending.",409);
      if(!credit&&!Number.isFinite(report.salesUSD))return reply("Missing daily sale total.");
      caption="BIG BROTHER "+(credit?"Daily Credit Report":"Daily Sale Summary")+
        "\n📍Location: "+location.location_name+"\n👤Salesman: "+salesman+
        (batch?"\n📦Batch: "+batch:"")+"\n🗓Sell Date: "+sellDates(dates)+
        (credit?"\n🧾Total Credit Invoices: "+n:"\n💶Total Sale in USD: "+usd(report.salesUSD))+
        "\n💳Total Credit in USD: "+usd(dollars/100)+"\n💳Total Credit in KHR: "+khr(riel);
    }
    // Bound each upload to one preview page. Never replay an ambiguous send.
    const messageIds:number[]=[];
    const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
    const started=Date.now();
    const stop=(reason:string,uncertain=false)=>{
      const done=messageIds.length;
      return reply("Telegram confirmed "+done+" of "+images.length+" pictures. "+reason+
        (uncertain?" Page "+(done+1)+" may have arrived.":"")+
        (done||uncertain?" Check the topic before resending to avoid duplicates.":""),502);
    };
    for(let i=0;i<images.length;i++){
      const img=images[i];
      const mime=img.mime||"image/jpeg";
      let bytes:Uint8Array;
      try{bytes=bytesFromBase64(String(img.data));}
      catch{return stop("Could not decode page "+(i+1)+".");}
      if(i)await pause(1100);
      for(let attempt=0;attempt<2;attempt++){
        const budget=105000-(Date.now()-started);
        if(budget<5000)return stop("Upload time limit reached before page "+(i+1)+".");
        const fd=new FormData();
        fd.append("chat_id",String(route.telegram_chat_id));
        if(route.telegram_thread_id)fd.append("message_thread_id",String(route.telegram_thread_id));
        if(i===images.length-1){
          fd.append("caption",caption);
          if(report)fd.append("caption_entities",titleEntity(caption));
        }
        fd.append("photo",new Blob([bytes],{type:mime}),"daily_sale_"+saleDate+"_page_"+(i+1)+(mime==="image/png"?".png":".jpg"));
        let status=0;
        try{
          const res=await fetch("https://api.telegram.org/bot"+token+"/sendPhoto",{
            method:"POST",body:fd,signal:AbortSignal.timeout(Math.min(35000,budget)),redirect:"error"
          });
          status=res.status;
          const result=await res.json();
          const wait=Number(result?.parameters?.retry_after);
          if(status===429&&result?.ok===false&&attempt===0&&Number.isInteger(wait)&&wait>0&&wait<=15){
            await pause(wait*1000+250);
            continue;
          }
          if(!res.ok||!result?.ok||!Number.isSafeInteger(result?.result?.message_id)){
            console.warn("Daily report upload unconfirmed",{status,page:i+1,pages:images.length});
            if(status===429)return stop("Telegram is rate limiting uploads. Please wait before trying again.");
            if(status===400||status===403)return stop("Telegram rejected page "+(i+1)+". Check the group topic, bot permissions and picture size.");
            return stop("Telegram did not confirm delivery.",true);
          }
          messageIds.push(result.result.message_id);
          break;
        }catch(error){
          // Fetch exceptions can contain the bot credential in the request URL.
          const timeout=error instanceof Error&&error.name==="TimeoutError";
          console.warn("Daily report transport failure",{status,page:i+1,pages:images.length,timeout});
          return stop(timeout?"Telegram upload timed out.":"Telegram connection interrupted.",true);
        }
      }
    }
    return Response.json({
      success:true,message:(credit?"Daily Credit Report sent to ":"Daily Sale pictures sent to ")+(route.topic_label||location.location_name),
      pages:images.length,telegram_message_ids:messageIds,destination:route.topic_label||location.location_name,
    });
  }),
};
