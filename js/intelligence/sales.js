// Local, deterministic sales queue. Never creates a Watch, promise or financial record.
(function(g){
 'use strict';
 const day=v=>{
   if(typeof v!=='string'||!/^\d{4}-\d\d-\d\d$/.test(v))return null;
   const t=Date.parse(v+'T00:00:00Z');
   return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===v?t/86400000:null;
 };
 const median=values=>{
   const a=values.slice().sort((x,y)=>x-y),i=Math.floor(a.length/2);
   return a.length%2?a[i]:(a[i-1]+a[i])/2;
 };
 // Robust recent interval. A single long gap cannot set the new baseline.
 function cycle(dates,now){
   const ds=[...new Set(dates)].sort((a,b)=>a-b).slice(-9);
   if(ds.length<4)return null;
   const gaps=ds.slice(1).map((d,i)=>d-ds[i]),m=median(gaps),age=now-ds.at(-1);
   const mad=median(gaps.map(x=>Math.abs(x-m)));
   const support=gaps.filter(x=>Math.abs(x-m)<=Math.max(1,m*.35)).length;
   if(m<2||m>120)return null;
   // Two mutually consistent new gaps against a stable older baseline:
   // allow a check-in after extra grace, never infer a SKU order from only these two.
   if(gaps.length>=6){
     const prior=gaps.slice(0,-2),base=median(prior),recent=gaps.slice(-2),pace=median(recent);
     const steady=prior.every(x=>Math.abs(x-base)<=Math.max(1,base*.3));
     if(steady&&pace>=2&&pace<=120&&Math.abs(recent[0]-recent[1])<=pace*.32&&
        recent.every(x=>x>base*1.5||x<base*.55)){
       return {age,m:pace,n:ds.length,adaptive:'shift',late:age>pace*1.3,ready:false,stale:age>Math.max(60,4*pace)};
     }
   }
   if(support<Math.ceil(.7*gaps.length)||mad>m*.3){
     if(gaps.length<6)return null;
     const ordered=gaps.slice().sort((a,b)=>a-b);
     if(ordered.at(-2)>ordered[1]*4)return null;
     const central=ordered.slice(1,-1),pace=central.reduce((a,b)=>a+b)/central.length;
     return {age,m:Math.round(pace),n:ds.length,adaptive:'spread',late:age>Math.max(1.38*pace,ordered.at(-2)),ready:false,stale:age>Math.max(60,4*pace)};
   }
   const grace=Math.ceil(Math.max(2,m*.22,2*mad));
   return {age,m,n:ds.length,delay:Math.round(age-m),late:age>=m+grace,
     ready:age>=Math.ceil(m-Math.min(2,m*.12)),stale:age>Math.max(60,4*m)};
 }
 // Walk forward using only completed gaps before each prediction. No current gap in the fit.
 function forecast(dates,now){
   const ds=[...new Set(dates)].sort((a,b)=>a-b).slice(-16);
   const fit=cycle(ds,now);
   if(!fit)return null;
   let tested=0,hits=0;
   for(let i=4;i<ds.length;i++){
     const prev=cycle(ds.slice(0,i),ds[i]);
     if(!prev)continue;
     tested++;
     if(Math.abs(prev.age-prev.m)<=Math.max(2,prev.m*.25))hits++;
   }
   const gaps=ds.slice(-3).map((d,i,a)=>i?d-a[i-1]:0).slice(1);
   const shifted=gaps.every(x=>x>fit.m*1.5)||gaps.every(x=>x<fit.m*.5);
   if(!fit.adaptive&&tested>=4&&hits/tested<.5){
     fit.ready=false;fit.late=fit.age>fit.m*1.42;fit.adaptive='spread';
   }
   return {...fit,tested,hits,weak:!fit.adaptive&&shifted};
 }
 function group(rows){
   const map=new Map();
   for(const r of rows||[])if(r&&r.customerId){
     if(!map.has(r.customerId))map.set(r.customerId,[]);
     map.get(r.customerId).push(r);
   }
   return id=>map.get(id)||[];
 }
 function rank(db,iso,env={}){
   const now=day(iso),out=[];
   if(now==null)return out;
   const family=id=>id&&(env.family?.(id)||id);
   const catalog=new Map((db.products||[]).filter(Boolean).map(p=>[p.id,p]));
   const bills=group(db.invoices),pay=group(db.payments),checks=group(db.checks),
     held=group(env.held),signals=group(env.watches),callbacks=group(env.followups),
     deliveries=group(db.deliveryPromises),promises=group(db.paymentPromises);
   const pending=r=>r.status==='pending';
   for(const c of db.customers||[]){
     if(!c||!c.id||c.oneOff||c.active===false)continue;
     const id=c.id;
     const orders=bills(id).filter(i=>day(i.date)!=null&&i.date<=iso&&Number.isFinite(+i.total)&&+i.total>0&&!i.voided&&!i.cancelled&&!['cancelled','void','draft'].includes(i.status));
     const returns=pay(id).filter(p=>p.method==='return'&&day(p.date)!=null&&p.date<=iso);
     const refunded=new Map();
     for(const r of returns)if(r.invoiceId)refunded.set(r.invoiceId,(refunded.get(r.invoiceId)||0)+Number(r.amount));
     const sales=orders.filter(i=>!(i.id&&refunded.get(i.id)>=Number(i.total))).sort((a,b)=>a.date.localeCompare(b.date));
     const dates=sales.map(i=>day(i.date)),last=dates.at(-1),cad=forecast(dates,now);
     const visits=(c.visits||[]).filter(v=>v&&day(v.date)!=null&&v.date<=iso).sort((a,b)=>(a.date+(a.time||'')).localeCompare(b.date+(b.time||'')));
     const v=visits.at(-1),vd=v?day(v.date):null;
     const next=v&&!v.nextVisitSkipped&&(last==null||last<=vd)?day(v.nextVisitDate):null;
     const jobs=[];
     const job=(date,kind,title,note,ref)=>{if(day(date)!=null)jobs.push({date,kind,title,note,ref})};
     if(next!=null)job(v.nextVisitDate,'visit','ویزیت برنامه‌ریزی‌شده',v.nextAction);
     for(const f of callbacks(id))job(f.suppression?.followUpDate,'follow','پیگیری قول تماس',f.productName||catalog.get(f.productId)?.name||f.reason?.comment,f.id);
     for(const p of deliveries(id).filter(pending))job(p.deliveryDate,'delivery','هماهنگی تحویل', (p.items||[]).map(x=>x.name).filter(Boolean).join('، ')||p.note);
     const locks=held(id).concat(env.acks?.(id)||[]);
     // A recorded order not yet matched to a bill deserves verification, never an automatic invoice.
     if(v?.ordered&&now-vd<=14&&!orders.some(i=>i.visitId===v.id||day(i.date)>=vd)&&
        !deliveries(id).some(p=>pending(p)||p.status==='done'&&p.date>=v.date))
       job(v.date,'verify','بررسی سفارش بدون فاکتور','در ویزیت سفارش ثبت شده است. پیش از صدور، فاکتور و تحویل احتمالی را بررسی کن.');
     for(const a of locks)if(a.decision==='follow_up_later'&&day(a.followUpDate)!=null&&!jobs.some(j=>j.kind==='follow'&&j.date===a.followUpDate))
       job(a.followUpDate,'follow','پیگیری قرار قبلی',catalog.get(a.productId)?.name||a.note);
     const due=jobs.filter(j=>j.date<=iso).sort((a,b)=>a.date.localeCompare(b.date));
     const caution=checks(id).some(x=>x.status==='bounced')?'چک برگشتی در سوابق؛ وضعیت تسویه را بررسی کن':
       promises(id).some(p=>pending(p)&&day(p.promiseDate)!=null&&p.promiseDate<iso)?'وعده پرداخت گذشته؛ ابتدا مانده را بررسی کن':'';
     const base={id,name:c.name||'بدون نام',route:c.route||c.region||'',caution,due,age:last==null?null:now-last};
     if(due.length){
       out.push({...base,kind:'due',score:500+Math.min(90,now-day(due[0].date)),title:due[0].title,
         why:due[0].note||'موعد ثبت‌شده رسیده است',ask:due[0].kind==='delivery'?'موجودی و ساعت تحویل را تأیید کن. تکمیل تحویل را در پرونده ثبت کن.':due[0].kind==='verify'?'جزئیات سفارش را با مشتری تأیید کن.':'نتیجه را در پرونده ثبت کن و در صورت نیاز موعد بعدی را مشخص کن.'});
       continue;
     }
     if(next>now||deliveries(id).some(pending)||jobs.some(j=>j.kind==='delivery')||callbacks(id).some(f=>!f.productId)||locks.some(a=>!a.productId&&!a.familyId))continue;
     if(vd!=null&&now-vd<3)continue;
     const blocked=new Set(locks.map(a=>a.familyId||family(a.productId)));
     for(const f of callbacks(id))blocked.add(family(f.productId));
     for(const visit of visits)for(const op of visit.offeredProducts||[]){
       if(!op?.productId)continue;
       if(['rejected','deferred'].includes(op.reaction)&&now-day(visit.date)<30&&!sales.some(i=>i.date>visit.date&&(i.items||[]).some(l=>family(l.productId)===family(op.productId))))blocked.add(family(op.productId));
     }
     const families=new Map();
     for(const i of sales)for(const it of i.items||[]){
       if(!it?.productId||!(+it.qty>0))continue;
       const key=family(it.productId),rec=families.get(key)||{days:[]};
       rec.days.push(day(i.date));rec.pid=it.productId;families.set(key,rec);
     }
     const products=[];
     for(const [key,r] of families){
       if(blocked.has(key))continue;
       const p=catalog.get(r.pid),pattern=forecast(r.days,now);
       if(!p||!p.name||p.active===false||p.discontinued||!(+p.stockQty>0)||!pattern?.ready||pattern.stale||pattern.weak)continue;
       if(returns.some(x=>day(x.date)>=r.days.at(-1)&&(!x.returnItems?.length||x.returnItems.some(t=>!t.productId||family(t.productId)===key))))continue;
       products.push({...pattern,name:p.name,pid:p.id});
     }
     products.sort((a,b)=>b.age/b.m-a.age/a.m);
     const best=products[0],watch=signals(id).find(o=>!o.productId||!blocked.has(family(o.productId)));
     const allHeld=families.size&&[...families.keys()].every(k=>blocked.has(k));
     if(allHeld)continue;
     const issue=returns.some(r=>now-day(r.date)<7&&(last==null||day(r.date)>=last));
     const strong=cad?.late&&!cad.stale&&!cad.weak;
     // Distinguish a missing staple from a stopped account, even after another SKU sold.
     const lost=best?.late&&last!=null&&now-last<2&&best.age>=best.m*1.6;
     let item;
     if(issue)item={kind:'review',title:'پیگیری رضایت پس از مرجوعی',why:'برگشت کالا در هفت روز اخیر',ask:'علت برگشت و نتیجه رسیدگی را بررسی کن.',score:95};
     else if(lost)item={kind:'review',title:'کالای همیشگی در خرید اخیر نبود',product:best.name,pattern:best,score:85,ask:'خرید اخیر انجام شده؛ علت نبود این کالا را در مراجعه بعدی بپرس.'};
     else if(last!=null&&now-last<2)continue;
     else if(strong||best){
       const risk=!!strong;
       const pat=risk?cad:best;
       const title=risk&&pat.adaptive==='shift'?'بررسی تغییر فاصلهٔ سفارش‌ها':risk&&pat.adaptive==='spread'?'احوال‌پرسی پس از وقفهٔ طولانی':risk?'بررسی وقفه در خرید':best.late?'بررسی توقف خرید کالا':'زمان بررسی موجودی مشتری';
       const ask=risk&&pat.adaptive?'برنامهٔ خریدتان تغییر کرده؟ چه زمانی برای هماهنگی مناسب‌تر است؟':risk?'از آخرین خرید راضی بودید؟ برای سفارش بعدی چه چیزی لازم دارید؟':
         'از '+best.name+' هنوز موجود دارید یا برای نوبت بعد هماهنگ کنیم؟';
       item={kind:risk?'retain':'order',title,pattern:pat,product:best?.name||'',ask,
         score:(risk?(pat.adaptive?245:300):200)+Math.min(40,pat.age/pat.m*10)+pat.n+(watch?3:0)};
     }else if(cad?.weak&&cad.late){
       item={kind:"review",title:"تغییر ریتم خرید",why:"فاصله‌های قبلی برای پیش‌بینی قابل اتکا نیستند",ask:"دوره جدید سفارش را با مشتری بررسی کن.",score:80};
     }else if(cad?.stale||watch||(last!=null&&now-last>=14&&now-last<=30&&new Set(dates).size===1)){
       item={kind:'review',title:cad?.stale?'بررسی امکان بازگشت':watch?'بررسی نشانه‌های واچ':'پیگیری تجربه خرید اول',
         why:cad?.stale?'وقفه طولانی؛ اعتبار الگوی قبلی کم است':watch?'شواهد برای پیشنهاد سفارش کافی نیست':'فقط یک روز خرید ثبت شده است',
         ask:'قبل از تماس، آخرین تعامل و وضعیت همکاری را مرور کن.',score:watch?.level==='high'?90:60};
     }
     if(!item)continue;
     if(item.pattern?.adaptive)item.product='';
     if(caution){item.kind='review';item.title='بررسی حساب پیش از پیشنهاد فروش';item.ask='ابتدا وضعیت مالی را از پرونده بررسی کن.';item.product='';item.score=98}
     const subject=signals(id).find(o=>!o.reason&&
       (item.product?family(o.productId)===family(best?.pid):!o.productId));
     out.push({...base,...item,watchId:subject?.id,watchLabel:subject?.productName||catalog.get(subject?.productId)?.name||''});
   }
   return out.sort((a,b)=>b.score-a.score||String(a.id).localeCompare(String(b.id)));
 }
 function current(cid){
   const ids=new Map((data.products||[]).filter(Boolean).map(p=>[p.id,p.analysisGroupId||p.id]));
   return rank(cid?{...data,customers:data.customers.filter(c=>c.id===cid)}:data,todayISO(),{family:id=>ids.get(id)||id,held:g.getHeldWatchDecisions?.(),
     watches:g.getActiveWatchOccurrences?.(),followups:g.getPendingWatchFollowUps?.(),acks:g.getActiveAcksForCustomer});
 }
 // Keep financial and prospect actions intact. Never turn a weak estimate into a sales call.
 function present(original,r){
   if(original&&(original.type==='prospect'||original.actionType==='payment_followup'||
       ['CHECK_BOUNCED','PAYMENT_OVERDUE'].includes(original.primarySignal?.category)))return original;
   if(!r)return original;
   const check=r.kind==='review'||r.caution;
   return {...original,type:'customer',customerId:r.id,name:r.name,
     action:r.title+(r.product?' · '+r.product:''),actionType:check?'investigate':'follow_up',
     urgency:r.kind==='due'?'high':'medium',reason:r.caution||r.why||r.ask,whyNow:''};
 }
 function forCustomer(id,original){
   try{return present(original,current(id)[0])}catch(e){console.warn('sales suggestion',e);return original}
 }
 g.SalesDesk={rank,cycle,forecast,current,day,present,forCustomer};
})(typeof window==='undefined'?module.exports:window);
