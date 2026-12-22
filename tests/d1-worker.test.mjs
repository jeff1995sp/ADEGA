import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../worker/index.js';
import {keysFor,validSubscription,bindPush,notifyExchange,notifyReady,encrypt} from '../worker/order-push.js';
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
const schema=read('../sql/d1/ESTRUTURA_BASE.sql')+read('../sql/d1/COMPLEMENTO_WORKER.sql');
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON;'+schema);
 sql.exec("INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-005','Jack com Red Bull','Whisky',4500,5,1,1),('produto-061','Água','Águas e Refrigerantes',250,10,1,0),('interno-864','Sadhu Longa','Tabacaria',500,10,1,1); INSERT INTO drink_options(id,option_group,name,active,stock) VALUES ('ice-1','ice','Gelo de água',1,5),('energy-1','energy','Red Bull Original',1,5),('energy-99','energy','Vibe Original',1,5);");
 let beforeBatch=null;
 const DB={
  prepare(query){
   const statement=sql.prepare(query);
   const wrap=(args=[])=>{
    const vals=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v);
    return {
     bind(...a){return wrap(a);},
     async first(){return statement.get(...vals)??null;},
     async all(){return {results:statement.all(...vals)};},
     async run(){return {meta:{changes:Number(statement.run(...vals).changes)}};}
    };
   };
   return wrap();
  },
  async batch(statements){
   if(beforeBatch){const f=beforeBatch;beforeBatch=null;f();}
   sql.exec('BEGIN');
   try{const r=[];for(const s of statements)r.push(await s.run());sql.exec('COMMIT');return r;}
   catch(e){sql.exec('ROLLBACK');throw e;}
  }
 };
 const env={DB,ADEGA_ADMIN_PIN:'local-test-admin-very-long',TV_PASSCODE:'local-test-tv-very-long'};
 const call=async(route,body,auth,method=body===undefined?'GET':'POST',extra={})=>{
  const response=await worker.fetch(new Request('https://test.local/api?route='+route,{method,headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+auth}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)}),env);
  return {status:response.status,data:await response.json()};
 };
 return {sql,call,env,hook:f=>{beforeBatch=f;}};
}
const payload=(over={})=>({first_name:'Teste',last_name:'Local',payment_method:'cash',cash_given_cents:5000,age_confirmed:true,items:[{id:'produto-005',quantity:1,ice_id:'ice-1',energy_id:'energy-1'},{id:'produto-061',quantity:1}],expected_total_cents:4750,request_id:crypto.randomUUID(),...over});
const login=async f=>{const r=await f.call('login',{username:'admin',password:f.env.ADEGA_ADMIN_PIN});assert.equal(r.status,200);return r.data.token;};
test('D1: login, sessões revogáveis, catálogo e pedidos fechados por padrão',async()=>{
 const f=setup();assert.equal((await f.call('health')).data.database,'D1');
 assert.equal((await f.call('admin-orders')).status,401);
 assert.equal((await f.call('login',{username:'admin',password:'wrong'})).status,401);
 const t=await login(f);
 const pubCatalog=(await f.call('catalog')).data.products;
 assert.ok(!pubCatalog.some(p=>p.category==='Tabacaria'));
 assert.ok(!pubCatalog.some(p=>p.id==='interno-878'&&p.price_cents===200));
 assert.ok(!pubCatalog.some(p=>p.id==='interno-885'&&p.price_cents===300));
 const internal=(await f.call('admin-catalog',undefined,t)).data.products;assert.ok(internal.some(p=>p.id==='interno-877'));assert.equal(internal.find(p=>p.id==='interno-864').stock,10);assert.equal(internal.find(p=>p.id==='interno-864').price_cents,500);
 assert.equal((await f.call('create-order',payload())).status,409);
 assert.equal((await f.call('admin-logout',{},t)).status,200);
 assert.equal((await f.call('admin-orders',undefined,t)).status,401);
});
test('D1: administrador pode entrar sem bloqueio após tentativas inválidas',async()=>{
 const f=setup();
 for(let i=0;i<8;i++){
  assert.equal((await f.call('login',{username:'admin',password:'wrong'})).status,401);
 }
 const t=await login(f);
 assert.ok(t);
 for(let i=0;i<6;i++)await login(f);
 assert.equal((await f.call('admin-orders',undefined,t)).status,200);
 assert.equal((await f.call('admin-orders')).status,401);
});
test('D1: zerar protege pedidos pagos ativos e arquiva vendas entregues',async()=>{
 const f=setup(),token=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 const order=(await f.call('create-order',payload())).data.order;
 const action=(action,value)=>f.call('admin-order-action',{id:order.id,action,value},token);
 assert.equal((await action('status','ready')).status,200);
 assert.equal((await action('paid')).status,200);
 f.sql.exec('UPDATE store_settings SET accepting_orders=0');
 const reset=(paid_count,active_count)=>f.call('admin-cash-reset',{confirmation:'ZERAR',paid_count,active_count},token);
 assert.equal((await reset(1,1)).status,409);
 assert.equal((await action('age')).status,200);
 assert.equal((await action('status','delivered')).status,200);
 assert.equal((await reset(0,0)).status,409);
 assert.equal((await reset(1,0)).status,200);
 const report=(await f.call('admin-cash',undefined,token)).data;
 assert.equal(report.total_cents,0);assert.equal(report.active_count,0);assert.equal(report.archives[0].total_cents,4750);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,4);
 assert.equal(f.sql.prepare('SELECT status FROM orders WHERE id=?').get(order.id).status,'delivered');
});
test('D1: reset financeiro preserva histórico, repõe recebido e reinicia numeração pública',async()=>{
 const f=setup(),token=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 const old=(await f.call('create-order',payload())).data.order;
 assert.equal(old.number,1);
 const reset=()=>f.call('admin-cash-reset',{confirmation:'ZERAR',paid_count:0,active_count:1},token);
 assert.equal((await reset()).status,409);
 f.sql.exec('UPDATE store_settings SET accepting_orders=0');
 assert.equal((await reset()).status,200);
 assert.equal(f.sql.prepare('SELECT status FROM orders WHERE id=?').get(old.id).status,'cancelled');
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,5);
 f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 const fresh=(await f.call('create-order',payload())).data.order;
 assert.equal(fresh.number,1);assert.notEqual(fresh.id,old.id);
 assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM orders').get().n,2);
 const tv=await f.call('tv',undefined,null,'GET',{'X-TV-Code':f.env.TV_PASSCODE});
 assert.equal(tv.data.orders[0].number,1);
 const track=await f.call('track',{id:fresh.id,token:fresh.token});assert.equal(track.data.order.order_no,1);
});
test('D1: pedido, troco, sabores, repetição segura e cancelamento sem duplicar estoque',async()=>{
 const f=setup(),t=await login(f);
 assert.equal((await f.call('admin-settings',{accepting_orders:true},t,'PATCH')).status,200);
 const p=payload(),a=await f.call('create-order',p);assert.equal(a.status,201,JSON.stringify(a.data));
 const id=a.data.order.id;assert.equal(a.data.order.total_cents,4750);
 const repeat=await f.call('create-order',p);assert.equal(repeat.data.order.id,id);
 const recover=await f.call('recover-order',{request_id:p.request_id});assert.equal(recover.data.order.id,id);
 assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM orders").get().n,1);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,4);
 assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-1'").get().stock,4);
 const admin=(await f.call('admin-orders',undefined,t)).data.orders[0];assert.equal(admin.cash_given_cents-admin.total_cents,250);assert.match(admin.order_items[0].product_name,/Gelo de água/);
 assert.equal((await f.call('admin-products',{id:'produto-005',unlimited:true},t,'PATCH')).status,200);
 assert.equal((await f.call('admin-cancel',{id},t)).status,200);
 assert.equal((await f.call('admin-cancel',{id},t)).status,409);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,5);
 assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-1'").get().stock,5);
});
test('D1: preço, estoque concorrente, pagamento e combinação incompatível bloqueados',async()=>{
 const f=setup();f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 for(const p of [payload({cash_given_cents:10}),payload({expected_total_cents:4000}),payload({payment_method:'pix'}),payload({items:[{id:'produto-005',quantity:1,ice_id:'ice-1',energy_id:'energy-99'}],expected_total_cents:4500})]){
  assert.ok((await f.call('create-order',p)).status>=400);
 }
 // Simula outra operação reduzindo estoque entre leitura e transação.
 f.hook(()=>f.sql.exec("UPDATE drink_options SET stock=0 WHERE id='energy-1'"));
 const a=await f.call('create-order',payload());assert.equal(a.status,409,JSON.stringify(a.data));
 assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,0);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,5);
 assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM order_items').get().n,0);
});
test('D1: TV protegida, entrega exige pagamento e maioridade, caixa soma venda real',async()=>{
 const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 const a=await f.call('create-order',payload());assert.equal(a.status,201);const id=a.data.order.id;
 const action=(action,value)=>f.call('admin-order-action',{id,action,value},t);
 assert.equal((await action('status','ready')).status,200);
 assert.equal((await action('status','ready')).status,409);
 assert.equal((await f.call('tv')).status,403);
 const tv=await f.call('tv',undefined,null,'GET',{'X-TV-Code':f.env.TV_PASSCODE});assert.equal(tv.data.orders[0].status,'ready');assert.ok(!tv.data.orders[0].voice);
 assert.equal((await action('status','delivered')).status,409);
 assert.equal((await action('paid')).status,200);
 assert.equal((await action('status','delivered')).status,409);
 assert.equal((await action('age')).status,200);
 assert.equal((await action('status','delivered')).status,200);
 const cash=await f.call('admin-cash',undefined,t);assert.equal(cash.data.total_cents,4750);assert.equal(cash.data.by_method.cash,4750);
 assert.equal(cash.data.item_count,2);assert.equal((await f.call('admin-cancel',{id},t)).status,409);
});
test('D1: foto autenticada e tamanho limitado, estoque e sabor editáveis',async()=>{
 const f=setup(),t=await login(f);
 const body={id:'produto-061',mime:'image/png',base64:Buffer.from([137,80,78,71,13,10,26,10,...Array(20).fill(0)]).toString('base64')};
 assert.equal((await f.call('admin-photo',body)).status,401);
 const result=await f.call('admin-photo',body,t);assert.equal(result.status,200,JSON.stringify(result.data));
 const image=await worker.fetch(new Request('https://test.local'+result.data.image_url),f.env);assert.equal(image.status,200);assert.equal(image.headers.get('Content-Type'),'image/png');
 assert.equal((await f.call('admin-stock',{id:'produto-061',mode:'add',quantity:3},t)).data.product.stock,13);
 assert.equal((await f.call('admin-drink-options',{id:'ice-1',active:false},t,'PATCH')).data.option.active,false);
});

test('Cloudflare: HTML navigation delegates unchanged to the assets router',async()=>{
 const config=JSON.parse(read('../wrangler.jsonc'));
 assert.equal(config.assets.html_handling,'auto-trailing-slash');
 assert.deepEqual(config.assets.run_worker_first,['/api','/api/*','/media/*']);
 for(const path of ['/','/admin','/admin.html','/tv','/tv.html']){
  const req=new Request('https://test.local'+path+'?check=1');
  const response=await worker.fetch(req,{ASSETS:{fetch(r){assert.equal(r.url,req.url);return new Response('asset');}}});
  assert.equal(await response.text(),'asset');
 }
});

test('D1: gelo avulso não aparece na vitrine nem entra em pedidos',async()=>{
 const f=setup();f.sql.exec("UPDATE store_settings SET accepting_orders=1; INSERT INTO products(id,name,category,price_cents,stock,active) VALUES ('produto-067','Gelo de água','Complementos',100,5,1);");
 const cat=await f.call('catalog');assert.ok(!cat.data.products.some(p=>p.id==='produto-067'));
 const attempt=await f.call('create-order',payload({items:[{id:'produto-067',quantity:1}],expected_total_cents:100}));
 assert.equal(attempt.status,409);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-067'").get().stock,5);
});
test('D1: cadastro de produto e foto aparecem no catálogo sem redeploy',async()=>{
 const f=setup(),t=await login(f);
 const saved=await f.call('admin-products',{name:'Bala teste',category:'Doces e Salgadinhos',price_cents:15,stock:20,unlimited:false,age_restricted:false},t);
 assert.equal(saved.status,201,JSON.stringify(saved.data));
 const id=saved.data.product.id;
 const body={id,mime:'image/png',base64:Buffer.from([137,80,78,71,13,10,26,10,...Array(20).fill(0)]).toString('base64')};
 const uploaded=await f.call('admin-photo',body,t);
 assert.equal(uploaded.status,200);
 const cat=await f.call('catalog');const p=cat.data.products.find(x=>x.id===id);
 assert.equal(p.image_url,uploaded.data.image_url);assert.equal(p.price_cents,15);assert.equal(p.active,false);
});

test('D1: Gin comum com energético custa 10 e com Red Bull custa 20, com estoque compartilhado',async()=>{
 const f=setup();
 f.sql.exec("UPDATE store_settings SET accepting_orders=1; INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-062','Gin (dose)','Gin',1000,5,1,1); INSERT INTO drink_options(id,option_group,name,active,stock) VALUES ('energy-common','energy','Energético',1,5);");
 const item=(energy_id)=>({id:'produto-062',quantity:1,ice_id:'ice-1',energy_id});
 const bad=await f.call('create-order',payload({items:[item('energy-1')],expected_total_cents:1000}));assert.equal(bad.status,409);
 const good=await f.call('create-order',payload({items:[item('energy-common'),item('energy-1')],expected_total_cents:3000}));assert.equal(good.status,201,JSON.stringify(good.data));assert.equal(good.data.order.total_cents,3000);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-062'").get().stock,3);
 assert.deepEqual(f.sql.prepare("SELECT unit_price_cents FROM order_items ORDER BY id").all().map(x=>x.unit_price_cents),[1000,2000]);
 assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-common'").get().stock,4);
 assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-1'").get().stock,4);
});

test('D1: batidas com e sem álcool são escolhas obrigatórias e chegam separadas ao admin',async()=>{
 const f=setup(),token=await login(f);
 f.sql.exec("UPDATE store_settings SET accepting_orders=1; INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-016','Açaí Batido','Batidas',1500,5,1,1)");
 const item={id:'produto-016',quantity:1};
 const req=(items,total=1500)=>payload({items,expected_total_cents:total});
 assert.equal((await f.call('create-order',req([item]))).status,409);
 assert.equal((await f.call('create-order',req([{...item,shake_alcohol:'invalido'}]))).status,400);
 const response=await f.call('create-order',req([{...item,shake_alcohol:'com'},{...item,shake_alcohol:'sem'}],3000));
 assert.equal(response.status,201,JSON.stringify(response.data));
 const order=(await f.call('admin-orders',undefined,token)).data.orders[0];
 assert.deepEqual(order.order_items.map(i=>i.product_name).sort(),['Açaí Batido | Com álcool','Açaí Batido | Sem álcool']);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-016'").get().stock,3);
});

test('D1: mais vendidos usa quantidade paga recente e disponível, não pedidos pendentes',async()=>{
 const f=setup();f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 const pending=await f.call('create-order',payload({items:[{id:'produto-061',quantity:3}],expected_total_cents:750}));assert.equal(pending.status,201);
 assert.deepEqual((await f.call('catalog')).data.best_sellers,[]);
 const paid=await f.call('create-order',payload());assert.equal(paid.status,201);
 f.sql.prepare("UPDATE orders SET payment_status='paid',paid_at=? WHERE id=?").run(new Date().toISOString(),paid.data.order.id);
 const paid2=await f.call('create-order',payload({items:[{id:'produto-061',quantity:2}],expected_total_cents:500}));assert.equal(paid2.status,201);
 f.sql.prepare("UPDATE orders SET payment_status='paid',paid_at=? WHERE id=?").run(new Date().toISOString(),paid2.data.order.id);
 assert.deepEqual((await f.call('catalog')).data.best_sellers,['produto-061','produto-005']);
 f.sql.exec("UPDATE products SET active=0 WHERE id='produto-061'");
 assert.deepEqual((await f.call('catalog')).data.best_sellers,['produto-005']);
 f.sql.exec("UPDATE orders SET paid_at='2020-01-01T00:00:00.000Z' WHERE payment_status='paid'");
 assert.deepEqual((await f.call('catalog')).data.best_sellers,[]);
});

test('D1: preço Ninho Trufado atualizado uma vez, caipirinha de cerveja visível',async()=>{
 const f=setup();f.sql.exec("INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-024','Ninho Trufado','Batidas',1200,5,1,1),('produto-026','Caipirinha de cerveja','Caipirinhas',0,0,0,1)");
 const a=await f.call('catalog');assert.equal(a.status,200);assert.equal(a.data.products.find(p=>p.id==='produto-024').price_cents,1500);assert.ok(a.data.products.some(p=>p.id==='produto-026'));
 f.sql.exec("UPDATE products SET price_cents=1700 WHERE id='produto-024'");
 assert.equal((await f.call('catalog')).data.products.find(p=>p.id==='produto-024').price_cents,1700);
 assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-024'").get().stock,5);
});

test('D1: tabacaria só aparece no admin, importação única sem sobrescrever estoque',async()=>{const f=setup(),token=await login(f);const first=await f.call('admin-catalog',undefined,token);assert.equal(first.status,200);assert.ok(first.data.products.some(p=>p.id==='interno-877'&&p.category==='Tabacaria'&&p.stock===0&&!p.active));f.sql.exec("UPDATE products SET stock=4,price_cents=500 WHERE id='interno-877'");const again=await f.call('admin-catalog',undefined,token);assert.equal(again.data.products.find(p=>p.id==='interno-877').stock,4);assert.equal(again.data.products.find(p=>p.id==='interno-877').price_cents,500);assert.ok(!(await f.call('catalog')).data.products.some(p=>p.id==='interno-877'&&p.category==='Tabacaria'));});

test('D1: vodka antiga Doses e categoria Vodka exigem gelo e energético; baixa correta de estoque',async()=>{const f=setup(),token=await login(f);f.sql.exec("UPDATE store_settings SET accepting_orders=1; INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-013','Absolut com Red Bull','Doses',2500,5,1,1),('produto-014','Cîroc com Red Bull','Vodka',6000,5,1,1)");const req=(items,total)=>payload({items,expected_total_cents:total,cash_given_cents:10000});for(const [id,price] of [['produto-013',2500],['produto-014',6000]]){assert.equal((await f.call('create-order',req([{id,quantity:1}],price))).status,409);assert.equal((await f.call('create-order',req([{id,quantity:1,ice_id:'ice-1',energy_id:'energy-99'}],price))).status,409);assert.equal((await f.call('create-order',req([{id,quantity:1,ice_id:'ice-1',energy_id:'energy-1'}],price))).status,201);assert.equal(f.sql.prepare('SELECT stock FROM products WHERE id=?').get(id).stock,4);}assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='ice-1'").get().stock,3);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-1'").get().stock,3);const orders=(await f.call('admin-orders',undefined,token)).data.orders;assert.equal(orders.length,2);assert.ok(orders.every(o=>o.order_items[0].product_name.includes('Red Bull Original')));});

test('D1: doses duplicadas não aparecem juntas; preserva estoque e ambos os registros no admin',async()=>{const f=setup(),token=await login(f);f.sql.exec("INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-011','Beefeater com Red Bull','Gin',3000,4,1,1),('produto-064','Beefeater (dose)','Gin',3000,3,1,1)");let rows=(await f.call('catalog')).data.products;assert.ok(rows.some(p=>p.id==='produto-064'));assert.ok(!rows.some(p=>p.id==='produto-011'));f.sql.exec("UPDATE products SET active=0 WHERE id='produto-064'");rows=(await f.call('catalog')).data.products;assert.ok(rows.some(p=>p.id==='produto-011'));assert.ok(!rows.some(p=>p.id==='produto-064'));const admin=(await f.call('admin-catalog',undefined,token)).data.products;assert.equal(admin.find(p=>p.id==='produto-011').stock,4);assert.equal(admin.find(p=>p.id==='produto-064').stock,3);});

test('D1: duplicados de Tabacaria são removidos, preços internos preservados e pedidos públicos bloqueados',async()=>{const f=setup(),token=await login(f);f.sql.exec("UPDATE store_settings SET accepting_orders=1; INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('interno-803','Isqueiro BIC','Headshop',700,3,1,0),('interno-801','Carvão','Tabacaria',0,0,0,1),('interno-804','Piteira','Tabacaria',0,0,0,1)");const pub=(await f.call('admin-catalog',undefined,token)).data.products;for(const dup of ['interno-800','interno-801','interno-803','interno-804','interno-805','interno-806','interno-807'])assert.ok(!pub.some(p=>p.id===dup),dup);assert.ok(pub.some(p=>p.id==='interno-870'&&p.category==='Tabacaria'&&p.stock===3));assert.ok(pub.some(p=>p.id==='interno-873'&&p.price_cents===100));assert.ok(pub.some(p=>p.id==='interno-867'&&p.price_cents===600));assert.ok(pub.some(p=>p.id==='interno-878'&&p.price_cents===200));assert.ok(pub.some(p=>p.id==='interno-885'&&p.price_cents===300));const order=await f.call('create-order',payload({items:[{id:'interno-864',quantity:1}],expected_total_cents:500,cash_given_cents:1000}));assert.equal(order.status,409,JSON.stringify(order.data));assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='interno-864'").get().stock,10);assert.equal((await f.call('admin-products',{id:'interno-885',stock:5,active:true},token,'PATCH')).status,200);});

test('D1: Dose Busca Brisa e Dose Malibu ficam em Gin e novos itens têm imagens locais',async()=>{const f=setup();f.sql.exec("INSERT INTO products(id,name,category,description,price_cents,stock,active,image_url,age_restricted) VALUES ('produto-077','Dose Busca Brisa','Bebidas','Dose Busca Brisa. Retirada no portão.',1500,5,1,'/imagens/foto-pendente.webp',1),('produto-078','Dose Malibu','Bebidas','Dose Malibu. Retirada no portão.',2000,5,1,'/imagens/foto-pendente.webp',1)");const pub=(await f.call('catalog')).data.products;const busca=pub.find(p=>p.id==='produto-077'),malibu=pub.find(p=>p.id==='produto-078'),kitkat=pub.find(p=>p.id==='produto-071'),pitu=pub.find(p=>p.id==='produto-079');assert.equal(busca.category,'Gin');assert.equal(busca.image_url,'/imagens/dose-busca-brisa.webp');assert.equal(busca.stock,5);assert.equal(malibu.category,'Gin');assert.equal(malibu.image_url,'/imagens/dose-malibu.webp');assert.equal(malibu.stock,5);assert.equal(kitkat.image_url,'/imagens/kitkat.webp');assert.equal(pitu.image_url,'/imagens/pitu-lata.webp');});

test('D1: novos pedidos em dinheiro e cartão presencial, rejeita pagamentos online sem integração',async()=>{const f=setup();f.sql.exec('UPDATE store_settings SET accepting_orders=1');for(const method of ['pix','apple','google'])assert.equal((await f.call('create-order',payload({payment_method:method}))).status,409,method);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,0);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,5);assert.equal((await f.call('create-order',payload())).status,201);});


test('D1: simulação removida; TV segue consultando fila real',async()=>{const f=setup(),token=await login(f);assert.equal((await f.call('admin-tv-demo',{action:'start'},token)).status,404);const tv=await f.call('tv',undefined,undefined,'GET',{'X-TV-Code':f.env.TV_PASSCODE});assert.equal(tv.status,200);assert.deepEqual(tv.data.orders,[]);assert.ok(!('demo' in tv.data));});

test('D1: finalização em dinheiro registra entrega e recebimento atomicamente e não duplica caixa',async()=>{const f=setup(),token=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const o=await f.call('create-order',payload());assert.equal(o.status,201);const id=o.data.order.id;const act=(extra)=>f.call('admin-order-action',{id,...extra},token);assert.equal((await act({action:'finishcash',received:true,age_confirmed:true})).status,409);assert.equal((await act({action:'voice',value:'female'})).status,200);assert.equal((await act({action:'status',value:'ready'})).status,200);assert.equal((await act({action:'finishcash',received:true})).status,409);assert.equal((await act({action:'finishcash',received:false,age_confirmed:true})).status,400);assert.equal(f.sql.prepare('SELECT payment_status FROM orders WHERE id=?').get(id).payment_status,'pending');assert.equal((await act({action:'finishcash',received:true,age_confirmed:true})).status,200);const row=f.sql.prepare('SELECT status,payment_status,paid_at,age_checked FROM orders WHERE id=?').get(id);assert.equal(row.status,'delivered');assert.equal(row.payment_status,'paid');assert.equal(row.age_checked,1);assert.ok(row.paid_at);assert.equal((await act({action:'finishcash',received:true,age_confirmed:true})).status,409);assert.equal((await f.call('admin-cash',undefined,token)).data.total_cents,4750);assert.equal((await f.call('admin-orders',undefined,token)).data.orders.length,0);});

test('D1: avaliações apenas de compras finalizadas, uma por pedido, privadas por padrão e notas preservadas na moderação',async()=>{const f=setup(),token=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const o=(await f.call('create-order',payload())).data.order;const input={id:o.id,token:o.token,rating:4,comment:'Muito bom!',share_name:false};assert.equal((await f.call('review',input)).status,409);assert.equal((await f.call('admin-order-action',{id:o.id,action:'voice',value:'female'},token)).status,200);assert.equal((await f.call('admin-order-action',{id:o.id,action:'status',value:'ready'},token)).status,200);assert.equal((await f.call('admin-order-action',{id:o.id,action:'finishcash',received:true,age_confirmed:true},token)).status,200);assert.equal((await f.call('review',{...input,rating:6})).status,400);assert.equal((await f.call('review',{...input,token:crypto.randomUUID()})).status,404);assert.equal((await f.call('review',input)).status,201);assert.equal((await f.call('review',input)).status,409);assert.equal((await f.call('track',{id:o.id,token:o.token})).data.order.reviewed,true);let pub=(await f.call('reviews')).data;assert.equal(pub.summary.count,1);assert.equal(pub.summary.average,4);assert.equal(pub.reviews[0].display_name,'Cliente');assert.equal(pub.reviews[0].comment,'Muito bom!');assert.ok(!('order_id' in pub.reviews[0]));assert.equal((await f.call('admin-reviews')).status,401);const row=(await f.call('admin-reviews',undefined,token)).data.reviews[0];assert.equal((await f.call('admin-reviews',{id:row.id,comment_hidden:true},token,'PATCH')).status,200);pub=(await f.call('reviews')).data;assert.equal(pub.reviews[0].comment,'');assert.equal(pub.summary.average,4);assert.equal(pub.summary.count,1);});

test('D1: proximidade opcional, bloqueia localização autorizada distante e não registra posição do cliente',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const loc={latitude:-23.6,longitude:-46.6,radius:50,enabled:true};assert.equal((await f.call('admin-location',loc,undefined,'PATCH')).status,401);assert.equal((await f.call('admin-location',{...loc,radius:0},t,'PATCH')).status,400);assert.equal((await f.call('admin-location',loc,t,'PATCH')).status,200);const pub=(await f.call('catalog')).data.store;assert.equal(pub.location_required,true);assert.equal(pub.location_radius,50);assert.ok(!('pickup_location' in pub));const position={latitude:loc.latitude,longitude:loc.longitude,accuracy:10,timestamp:Date.now()};for(const pos of [{...position,latitude:-23.61},{...position,accuracy:100},{...position,timestamp:Date.now()-180000},{...position,latitude:loc.latitude+0.0006,accuracy:20}])assert.equal((await f.call('create-order',payload({position:pos}))).status,409);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,0);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,5);const border={...position,latitude:loc.latitude+0.0004,accuracy:20};assert.equal((await f.call('check-location',{position:border})).data.allowed,true);assert.equal((await f.call('check-location',{position:{...position,latitude:loc.latitude+0.0006}})).data.allowed,false);const body=payload({position:border});assert.equal((await f.call('create-order',body)).status,201);assert.equal((await f.call('create-order',{...body,position:undefined})).status,201);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,1);assert.ok(!('position' in f.sql.prepare('SELECT * FROM orders').get()));const noGps=await f.call('create-order',payload());assert.equal(noGps.status,201);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,2);});

test('D1: endereço do portão é salvo com a regra e permanece fora do catálogo público',async()=>{const f=setup(),t=await login(f);const location={latitude:-23.6,longitude:-46.6,radius:50,enabled:true,address:'Rua Exemplo, 34 - Bairro'};const result=await f.call('admin-location',location,t,'PATCH');assert.equal(result.status,200);assert.equal(result.data.location.address,location.address);assert.equal((await f.call('admin-catalog',undefined,t)).data.store.pickup_address,location.address);assert.ok(!('pickup_address' in (await f.call('catalog')).data.store));assert.equal((await f.call('admin-location',{...location,address:''},t,'PATCH')).status,400);assert.equal((await f.call('admin-catalog',undefined,t)).data.store.pickup_address,location.address);});

test('D1: aviso de alta demanda só é alterado pelo admin e aparece na TV',async()=>{const f=setup(),t=await login(f),tv=()=>f.call('tv',undefined,undefined,'GET',{'X-TV-Code':f.env.TV_PASSCODE});assert.equal((await tv()).data.high_demand,false);assert.equal((await f.call('admin-demand',{enabled:true},undefined,'PATCH')).status,401);assert.equal((await f.call('admin-demand',{enabled:true},t,'PATCH')).status,200);assert.equal((await tv()).data.high_demand,true);assert.equal((await f.call('admin-orders',undefined,t)).data.high_demand,true);await f.call('admin-demand',{enabled:false},t,'PATCH');assert.equal((await tv()).data.high_demand,false);});
test('D1: arquiva somente vendas selecionadas, preserva estoque e permite recuperar relatório',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const make=async()=>{const r=await f.call('create-order',payload());assert.equal(r.status,201);const id=r.data.order.id;await f.call('admin-order-action',{id,action:'voice',value:'female'},t);await f.call('admin-order-action',{id,action:'status',value:'ready'},t);assert.equal((await f.call('admin-order-action',{id,action:'finishcash',received:true,age_confirmed:true},t)).status,200);return id;};const x=await make(),y=await make();const before=(await f.call('admin-cash',undefined,t)).data;assert.equal(before.total_cents,9500);assert.equal((await f.call('admin-cash-archive',{kind:'test',confirmation:'TESTE',ids:[x]})).status,401);assert.equal((await f.call('admin-cash-archive',{kind:'closed',confirmation:'FECHAR',ids:[x]},t)).status,409);const result=await f.call('admin-cash-archive',{kind:'test',confirmation:'TESTE',ids:[x]},t);assert.equal(result.status,200);assert.equal((await f.call('admin-cash',undefined,t)).data.total_cents,4750);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,2);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,3);const report=await f.call('admin-cash-report',{id:result.data.batch_id},t);assert.equal(report.data.transactions[0].id,x);assert.equal((await f.call('admin-cash-archive',{kind:'test',confirmation:'TESTE',ids:[x]},t)).status,409);assert.equal((await f.call('admin-cash-archive',{kind:'closed',confirmation:'FECHAR',ids:[y]},t)).status,200);assert.equal((await f.call('admin-cash',undefined,t)).data.total_cents,0);assert.equal((await f.call('admin-cash',undefined,t)).data.archives.length,2);});

test('D1: cartão presencial não exige troco e finaliza somente após receber na maquininha',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const r=await f.call('create-order',payload({payment_method:'card',cash_given_cents:null}));assert.equal(r.status,201);const id=r.data.order.id;const act=body=>f.call('admin-order-action',{id,...body},t);assert.equal((await act({action:'finishcard',received:true,age_confirmed:true})).status,409);await act({action:'voice',value:'female'});await act({action:'status',value:'ready'});assert.equal((await act({action:'finishcash',received:true,age_confirmed:true})).status,409);assert.equal((await act({action:'finishcard',received:false,age_confirmed:true})).status,400);assert.equal((await act({action:'finishcard',received:true,age_confirmed:true})).status,200);assert.equal((await act({action:'finishcard',received:true,age_confirmed:true})).status,409);assert.equal((await f.call('admin-cash',undefined,t)).data.by_method.card,4750);});

test('D1: alta demanda automática inicia no sexto pedido e termina ao voltar a cinco',async()=>{const f=setup(),t=await login(f),tv=()=>f.call('tv',undefined,undefined,'GET',{'X-TV-Code':f.env.TV_PASSCODE});const ids=[];for(let n=0;n<6;n++){const id=crypto.randomUUID();ids.push(id);f.sql.prepare("INSERT INTO orders(id,public_token,first_name,last_name,payment_method,total_cents,status) VALUES(?,?,?,?,?,?,?)").run(id,crypto.randomUUID(),'Teste','Local','cash',100,'received');if(n===4){const r=await tv();assert.equal(r.data.high_demand,false);assert.equal(r.data.demand_count,5);}}let r=await tv();assert.equal(r.data.high_demand,true);assert.equal(r.data.demand_count,6);assert.equal((await f.call('admin-orders',undefined,t)).data.high_demand,true);f.sql.prepare("UPDATE orders SET status='ready' WHERE id=?").run(ids[0]);r=await tv();assert.equal(r.data.high_demand,false);assert.equal(r.data.demand_count,5);});

test('D1: auditoria persistente de preços, estoque e cancelamentos, protegida por login',async()=>{
 const f=setup(),token=await login(f);
 assert.equal((await f.call('admin-audit',{})).status,401);
 assert.equal((await f.call('admin-settings',{accepting_orders:true},token,'PATCH')).status,200);
 assert.equal((await f.call('admin-products',{id:'produto-061',price_cents:300},token,'PATCH')).status,200);
 assert.equal((await f.call('admin-stock',{id:'produto-061',mode:'add',quantity:2},token)).status,200);
 const order=await f.call('create-order',payload({expected_total_cents:4800}));assert.equal(order.status,201,JSON.stringify(order.data));
 assert.equal((await f.call('admin-cancel',{id:order.data.order.id},token)).status,200);
 const audit=await f.call('admin-audit',{},token);assert.equal(audit.status,200);
 assert.ok(audit.data.events.some(e=>e.kind==='price'&&Number(e.old_value)===250&&Number(e.new_value)===300));
 assert.ok(audit.data.events.some(e=>e.kind==='stock'&&Number(e.new_value)===12));
 assert.ok(audit.data.events.some(e=>e.kind==='cancel'&&e.new_value==='cancelled'));
 const filtered=await f.call('admin-audit',{kind:'price'},token);assert.ok(filtered.data.events.length&&filtered.data.events.every(e=>e.kind==='price'));
});

test('D1: voz masculina opcional preservada ao avançar pedido',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const r=await f.call('create-order',payload());assert.equal(r.status,201);const id=r.data.order.id;const act=(action,value)=>f.call('admin-order-action',{id,action,value},t);assert.equal((await act('status','preparing')).status,200);assert.equal((await act('voice','male')).status,200);assert.equal((await act('status','ready')).status,200);const tv=await f.call('tv',undefined,null,'GET',{'X-TV-Code':f.env.TV_PASSCODE});assert.equal(tv.data.orders[0].voice,'male');assert.equal(tv.data.orders[0].status,'ready');});

test('D1: nomes iguais mantêm números distintos e retirada simples, sem código adicional',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const a=(await f.call('create-order',payload({first_name:'João',last_name:'Vitor'}))).data.order;const b=(await f.call('create-order',payload({first_name:'Joao',last_name:'Vitor'}))).data.order;assert.notEqual(a.number,b.number);assert.ok(!('pickup_code' in a));const track=await f.call('track',{id:a.id,token:a.token});assert.equal(track.data.order.order_no,a.number);assert.ok(!('public_token' in track.data.order)&&!('pickup_code' in track.data.order));assert.equal((await f.call('track',{id:a.id,token:b.token})).status,404);const rows=(await f.call('admin-orders',undefined,t)).data.orders;assert.equal(rows.length,2);assert.ok(rows.every(o=>o.duplicate_name&&!('pickup_code' in o)&&!('public_token' in o)));const act=(id,extra)=>f.call('admin-order-action',{id,...extra},t);await act(a.id,{action:'status',value:'ready'});await act(b.id,{action:'status',value:'ready'});const tv=(await f.call('tv',undefined,null,'GET',{'X-TV-Code':f.env.TV_PASSCODE})).data.orders;assert.ok(tv.every(o=>!('pickup_code' in o)&&!('public_token' in o)));assert.equal(new Set(tv.map(o=>o.number)).size,2);const finish={action:'finishcash',received:true,age_confirmed:true};assert.equal((await act(a.id,{...finish,received:false})).status,400);assert.equal((await act(a.id,{...finish,age_confirmed:false})).status,409);assert.equal((await act(a.id,finish)).status,200);assert.equal((await act(a.id,finish)).status,409);assert.equal((await act(b.id,finish)).status,200);assert.equal((await f.call('admin-cash',undefined,t)).data.total_cents,9500);});

test('D1: cancelamento após preparo permite preservar baixa física e não duplica estoque',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const o=(await f.call('create-order',payload())).data.order;assert.equal((await f.call('admin-order-action',{id:o.id,action:'status',value:'ready'},t)).status,200);assert.equal((await f.call('admin-cancel',{id:o.id,restore_stock:false},t)).status,200);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,4);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='ice-1'").get().stock,4);assert.equal((await f.call('admin-cancel',{id:o.id,restore_stock:true},t)).status,409);assert.equal((await f.call('admin-cash',undefined,t)).data.total_cents,0);});
const pushB64=b=>Buffer.from(b).toString('base64url');
async function testSubscription(){const pair=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);const pub=new Uint8Array(await crypto.subtle.exportKey('raw',pair.publicKey)),auth=crypto.getRandomValues(new Uint8Array(16));return {pair,pub,auth,sub:{endpoint:'https://fcm.googleapis.com/fcm/send/mock-test-only',keys:{p256dh:pushB64(pub),auth:pushB64(auth)}}};}
test('Web Push: valida origem, formato, criptografia e conteúdo da notificação',async()=>{const {pair,pub,auth,sub}=await testSubscription();assert.equal(validSubscription(sub),true);for(const endpoint of ['http://fcm.googleapis.com/x','https://fcm.googleapis.com.evil.test/x','https://127.0.0.1/x','https://user@fcm.googleapis.com/x'])assert.equal(validSubscription({...sub,endpoint}),false);assert.equal(validSubscription(null),false);const msg={body:'Seu pedido está pronto!',tag:'teste'};const wire=await encrypt(sub,msg);const salt=wire.slice(0,16),keyLength=wire[20],server=wire.slice(21,21+keyLength);assert.equal(keyLength,65);assert.equal(new DataView(wire.buffer).getUint32(16),4096);const remote=await crypto.subtle.importKey('raw',server,{name:'ECDH',namedCurve:'P-256'},false,[]);const secret=new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH',public:remote},pair.privateKey,256));const enc=new TextEncoder();const hkdf=async(ikm,salt,info,n)=>new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF',hash:'SHA-256',salt,info},await crypto.subtle.importKey('raw',ikm,'HKDF',false,['deriveBits']),n*8));const ikm=await hkdf(secret,auth,Buffer.concat([enc.encode('WebPush: info\0'),pub,server]),32);const key=await hkdf(ikm,salt,enc.encode('Content-Encoding: aes128gcm\0'),16),iv=await hkdf(ikm,salt,enc.encode('Content-Encoding: nonce\0'),12);const clear=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv},await crypto.subtle.importKey('raw',key,'AES-GCM',false,['decrypt']),wire.slice(21+keyLength)));assert.equal(clear.at(-1),2);assert.deepEqual(JSON.parse(new TextDecoder().decode(clear.slice(0,-1))),msg);});
test('D1: inscrição push na criação, chave estável, envio único e proteção do token',async()=>{const f=setup(),t=await login(f),{sub}=await testSubscription();f.sql.exec('UPDATE store_settings SET accepting_orders=1');const key=(await f.call('push-key')).data.public_key;assert.equal(key,(await f.call('push-key')).data.public_key);assert.equal(key,(await keysFor({prepare:q=>{const st=f.sql.prepare(q);return {bind:(...args)=>({first:async()=>st.get(...args),run:async()=>st.run(...args)})};}})).publicKey);const order=(await f.call('create-order',payload({subscription:sub}))).data.order;assert.ok(f.sql.prepare('SELECT subscription FROM order_push WHERE order_id=?').get(order.id));assert.equal((await f.call('order-push',{id:order.id,token:crypto.randomUUID(),subscription:sub})).status,404);assert.equal((await f.call('order-push',{id:order.id,token:order.token,subscription:{...sub,endpoint:'https://evil.test'}})).status,400);const DB={prepare(q){const st=f.sql.prepare(q);return {bind(...args){return {first:async()=>st.get(...args)??null,run:async()=>st.run(...args)};}};}};let calls=0;const fake=async(url,init)=>{calls++;assert.equal(url,sub.endpoint);assert.match(init.headers.Authorization,/^vapid t=/);assert.equal(init.headers['Content-Encoding'],'aes128gcm');assert.ok(init.body.length>80);return new Response(null,{status:201});};assert.equal(await notifyReady(DB,order.id,'https://test.local',fake),false);assert.equal(calls,0);f.sql.prepare("UPDATE orders SET status='ready',ready_at=? WHERE id=?").run(new Date().toISOString(),order.id);assert.equal(await notifyReady(DB,order.id,'https://test.local',fake),true);assert.equal(await notifyReady(DB,order.id,'https://test.local',fake),false);assert.equal(calls,1);await bindPush(DB,order.id,sub);assert.equal(await notifyReady(DB,order.id,'https://test.local',fake),false);assert.equal((await f.call('admin-order-action',{id:order.id,action:'finishcash',received:true,age_confirmed:true},t)).status,200);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM order_push').get().n,0);});

test('D1: 20 unidades, dois clientes de 10 esgotam imediatamente e terceiro não consegue comprar',async()=>{const f=setup(),t=await login(f);f.sql.exec("UPDATE store_settings SET accepting_orders=1; UPDATE products SET stock=20 WHERE id='produto-061'");const buy=(qty,first='Cliente')=>payload({first_name:first,items:[{id:'produto-061',quantity:qty}],expected_total_cents:qty*250,cash_given_cents:qty*250});const stock=async()=>{const c=await f.call('catalog');assert.equal(c.status,200);return c.data.products.find(p=>p.id==='produto-061').stock;};assert.equal(await stock(),20);const p=buy(10),a=await f.call('create-order',p);assert.equal(a.status,201);assert.equal(await stock(),10);const b=await f.call('create-order',buy(10,'Outro'));assert.equal(b.status,201);assert.equal(await stock(),0);assert.equal((await f.call('create-order',buy(1))).status,409);assert.equal((await f.call('create-order',p)).data.order.id,a.data.order.id);assert.equal(await stock(),0);assert.equal((await f.call('admin-cancel',{id:a.data.order.id},t)).status,200);assert.equal(await stock(),10);assert.equal((await f.call('admin-cancel',{id:a.data.order.id},t)).status,409);assert.equal(await stock(),10);assert.equal((await f.call('create-order',buy(10))).status,201);assert.equal(await stock(),0);});
test('D1: dez clientes de duas unidades cada esgotam vinte, sem estoque negativo',async()=>{const f=setup();f.sql.exec("UPDATE store_settings SET accepting_orders=1; UPDATE products SET stock=20 WHERE id='produto-061'");const buy=()=>f.call('create-order',payload({items:[{id:'produto-061',quantity:2}],expected_total_cents:500,cash_given_cents:500}));for(let i=0;i<10;i++){assert.equal((await buy()).status,201);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-061'").get().stock,20-(i+1)*2);}assert.equal((await buy()).status,409);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,10);assert.equal(f.sql.prepare("SELECT SUM(quantity) n FROM stock_reservations WHERE item_id='produto-061'").get().n,20);});
test('D1: disputa pelas últimas dez unidades entre leitura e gravação cancela a transação inteira',async()=>{const f=setup();f.sql.exec("UPDATE store_settings SET accepting_orders=1; UPDATE products SET stock=20 WHERE id='produto-061'");const buy=()=>f.call('create-order',payload({items:[{id:'produto-061',quantity:10}],expected_total_cents:2500,cash_given_cents:2500}));assert.equal((await buy()).status,201);f.hook(()=>f.sql.exec("UPDATE products SET stock=0 WHERE id='produto-061'"));assert.equal((await buy()).status,409);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-061'").get().stock,0);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM orders').get().n,1);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM order_items').get().n,1);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM stock_reservations').get().n,1);});

test('D1: cliente cancela somente pedido próprio ainda recebido, restitui estoque uma única vez',async()=>{const f=setup(),t=await login(f);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const first=(await f.call('create-order',payload())).data.order;const second=(await f.call('create-order',payload())).data.order;assert.equal((await f.call('cancel-order',{id:first.id,token:second.token})).status,404);assert.equal((await f.call('cancel-order',{id:first.id,token:first.token})).status,200);assert.equal((await f.call('cancel-order',{id:first.id,token:first.token})).status,200);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,4);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='ice-1'").get().stock,4);assert.equal((await f.call('track',{id:first.id,token:first.token})).data.order.status,'cancelled');assert.equal((await f.call('admin-order-action',{id:second.id,action:'status',value:'preparing'},t)).status,200);assert.equal((await f.call('cancel-order',{id:second.id,token:second.token})).status,409);assert.equal((await f.call('admin-order-action',{id:second.id,action:'status',value:'ready'},t)).status,200);assert.equal((await f.call('cancel-order',{id:second.id,token:second.token})).status,409);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,4);});
test('D1: cancelamento do cliente perde a disputa se o admin iniciou preparo antes da transação',async()=>{const f=setup();f.sql.exec('UPDATE store_settings SET accepting_orders=1');const o=(await f.call('create-order',payload())).data.order;f.hook(()=>f.sql.prepare("UPDATE orders SET status='preparing' WHERE id=?").run(o.id));assert.equal((await f.call('cancel-order',{id:o.id,token:o.token})).status,409);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-005'").get().stock,4);assert.equal((await f.call('track',{id:o.id,token:o.token})).data.order.status,'preparing');});

test('D1: cinco refrigerantes com estoque inicial independente, preço anterior e nenhuma reposição automática',async()=>{const f=setup();const token=await login(f);f.sql.exec("INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-030','Refrigerante em lata','Águas e Refrigerantes',550,17,1,0);");const list=await f.call('catalog');const rows=list.data.products.filter(p=>p.id.startsWith('refri-'));assert.equal(rows.length,5);assert.ok(rows.some(p=>p.id==='refri-coca-cola'));assert.ok(rows.every(p=>p.stock===10&&p.price_cents===550&&p.active));assert.equal(f.sql.prepare("SELECT active FROM products WHERE id='produto-030'").get().active,0);assert.equal((await f.call('admin-stock',{id:'refri-sprite',mode:'set',quantity:2},token)).status,200);await f.call('catalog');assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='refri-sprite'").get().stock,2);f.sql.exec('UPDATE store_settings SET accepting_orders=1');const order=await f.call('create-order',payload({items:[{id:'refri-sprite',quantity:2}],expected_total_cents:1100,cash_given_cents:1100}));assert.equal(order.status,201,JSON.stringify(order.data));assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='refri-sprite'").get().stock,0);assert.equal((await f.call('create-order',payload({items:[{id:'refri-sprite',quantity:1}],expected_total_cents:550,cash_given_cents:550}))).status,409);});
test('D1: numeração diária reinicia só com fila vazia e conserva caixa e histórico',async()=>{const f=setup(),token=await login(f);assert.equal((await f.call('admin-order-number')).status,401);assert.equal((await f.call('admin-order-number',undefined,token)).data.settings.hour,6);f.sql.exec("UPDATE store_settings SET accepting_orders=1");const first=(await f.call('create-order',payload())).data.order;assert.equal(first.number,1);f.sql.exec("UPDATE order_number_settings SET last_day='2000-01-01'");const second=(await f.call('create-order',payload())).data.order;assert.equal(second.number,2);assert.equal((await f.call('admin-order-number',{action:'reset',confirmation:'REINICIAR'},token)).status,409);for(const o of [first,second]){assert.equal((await f.call('admin-order-action',{id:o.id,action:'status',value:'ready'},token)).status,200);assert.equal((await f.call('admin-order-action',{id:o.id,action:'finishcash',received:true,age_confirmed:true},token)).status,200);}const third=(await f.call('create-order',payload())).data.order;assert.equal(third.number,1);assert.equal((await f.call('track',{id:second.id,token:second.token})).data.order.order_no,2);assert.equal((await f.call('admin-cash',undefined,token)).data.total_cents,9500);assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM orders").get().n,3);});

test('D1: gin com energético Tropical ou Melancia mantém preço da dose de dez reais e Red Bull custa vinte',async()=>{const f=setup(),token=await login(f);await f.call('catalog');f.sql.exec("UPDATE store_settings SET accepting_orders=1; INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-062','Gin (dose)','Gin',1000,5,1,1);");const opts=()=>f.call('catalog');assert.ok(!(await opts()).data.drink_options.some(o=>o.id==='energy-101'||o.id==='energy-102'));f.sql.exec("UPDATE drink_options SET stock=2,active=1 WHERE id IN ('energy-101','energy-102')");for(const [id,price] of [['energy-101',1000],['energy-102',1000],['energy-1',2000]]){const r=await f.call('create-order',payload({items:[{id:'produto-062',quantity:1,ice_id:'ice-1',energy_id:id}],expected_total_cents:price,cash_given_cents:price}));assert.equal(r.status,201,JSON.stringify(r.data));assert.equal(r.data.order.total_cents,price);}assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-101'").get().stock,1);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-102'").get().stock,1);});

test('D1: Vibe incluso e ilimitado, sem reserva física; whisky e gelo continuam limitados',async()=>{const f=setup(),token=await login(f);f.sql.exec("UPDATE store_settings SET accepting_orders=1; UPDATE drink_options SET active=0,stock=0,unlimited=0 WHERE id='energy-99'; INSERT INTO products(id,name,category,price_cents,stock,active,age_restricted) VALUES ('produto-007','Cavalo com Vibe','Whisky',2000,2,1,1)");const r=await f.call('catalog');const vibe=r.data.drink_options.find(o=>o.id==='energy-99');assert.equal(vibe.active,true);assert.equal(vibe.unlimited,true);assert.equal(vibe.stock,0);assert.equal((await f.call('admin-drink-options',{id:'energy-99',active:false},token,'PATCH')).status,200);assert.ok(!(await f.call('catalog')).data.drink_options.some(o=>o.id==='energy-99'));assert.equal((await f.call('admin-drink-options',{id:'energy-99',stock:2},token,'PATCH')).status,409);assert.equal((await f.call('admin-drink-options',{id:'energy-99',active:true},token,'PATCH')).status,200);const buy=()=>f.call('create-order',payload({items:[{id:'produto-007',quantity:1,ice_id:'ice-1',energy_id:'energy-99'}],expected_total_cents:2000,cash_given_cents:2000}));assert.equal((await buy()).status,201);assert.equal((await buy()).status,201);assert.equal((await buy()).status,409);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='produto-007'").get().stock,0);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='ice-1'").get().stock,3);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-99'").get().stock,0);assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM stock_reservations WHERE item_id='energy-99'").get().n,0);});

test('D1: Red Bull 250 ml avulso a R$12, só Original com três, saldo compartilhado e devolução única',async()=>{const f=setup(),token=await login(f);const data=(await f.call('catalog')).data;const rows=data.products.filter(p=>p.id.startsWith('redbull-'));assert.equal(rows.length,14);assert.deepEqual(rows.filter(p=>p.active&&p.stock>0).map(p=>[p.id,p.stock,p.price_cents]),[['redbull-1',3,1200]]);f.sql.exec("UPDATE store_settings SET accepting_orders=1; UPDATE drink_options SET stock=3 WHERE id='energy-1'");const dose={id:'produto-005',quantity:1,ice_id:'ice-1',energy_id:'energy-1'},can={id:'redbull-1',quantity:2};const buy=(items,total)=>f.call('create-order',payload({items,expected_total_cents:total,cash_given_cents:total}));assert.equal((await buy([{...can,quantity:3},dose],8100)).status,409);const order=await buy([can,dose],6900);assert.equal(order.status,201,JSON.stringify(order.data));assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-1'").get().stock,0);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='redbull-1'").get().stock,1);assert.equal((await buy([{...can,quantity:1}],1200)).status,409);assert.equal((await f.call('cancel-order',{id:order.data.order.id,token:order.data.order.token})).status,200);assert.equal(f.sql.prepare("SELECT stock FROM drink_options WHERE id='energy-1'").get().stock,3);assert.equal(f.sql.prepare("SELECT stock FROM products WHERE id='redbull-1'").get().stock,3);assert.equal((await f.call('admin-stock',{id:'redbull-1',mode:'set',quantity:2},token)).status,200);assert.equal((await f.call('catalog')).data.products.find(p=>p.id==='redbull-1').stock,2);});

test('D1: TV avisa sobre pedidos que saem antes dos anteriores, inclusive após entrega, e limpa quando fila normaliza',async()=>{const f=setup(),tv=()=>f.call('tv',undefined,undefined,'GET',{'X-TV-Code':f.env.TV_PASSCODE});const add=(status)=>{const id=crypto.randomUUID();f.sql.prepare("INSERT INTO orders(id,public_token,first_name,last_name,payment_method,total_cents,status) VALUES(?,?,?,?,?,?,?)").run(id,crypto.randomUUID(),'Teste','Local','cash',100,status);return id;};assert.equal((await tv()).data.out_of_sequence,false);add('delivered');const a=add('received'),b=add('preparing');assert.equal((await tv()).data.out_of_sequence,false);const fast=add('ready');let r=await tv();assert.equal(r.data.out_of_sequence,true);assert.equal(r.data.orders.length,3);f.sql.prepare("UPDATE orders SET status='delivered' WHERE id=?").run(fast);r=await tv();assert.equal(r.data.out_of_sequence,true);assert.equal(r.data.orders.length,2);for(const id of [a,b])f.sql.prepare("UPDATE orders SET status='ready' WHERE id=?").run(id);assert.equal((await tv()).data.out_of_sequence,false);add('received');assert.equal((await tv()).data.out_of_sequence,false);});

test('Estoque • reserva, edição sem quantidade e conflito na contagem',async()=>{
 const f=setup(),t=await login(f),id='produto-061';
 f.sql.exec('UPDATE store_settings SET accepting_orders=1');
 const patch=change=>f.call('admin-products',{id,...change},t,'PATCH');
 const order=(await f.call('create-order',payload())).data.order;
 assert.equal((await patch({description:'Água gelada'})).data.product.stock,9);
 assert.equal((await patch({price_cents:550,stock_change:{before:10,after:12}})).status,409);
 assert.equal((await f.call('admin-stock',{id,mode:'set',quantity:10,expected_stock:10},t)).status,409);
 assert.equal(f.sql.prepare('SELECT price_cents FROM products WHERE id=?').get(id).price_cents,250);
 assert.equal((await f.call('admin-cancel',{id:order.id,restore_stock:true},t)).status,200);
 assert.equal(f.sql.prepare('SELECT stock FROM products WHERE id=?').get(id).stock,10);
 assert.equal((await patch({stock_change:{before:10,after:12}})).data.product.stock,12);
});
test('Fila • mesmos 251 pedidos no admin e na TV. Operação Solo sincronizada entre sessões',async()=>{
 const f=setup(),a=await login(f),b=await login(f);
 const add=f.sql.prepare("INSERT INTO orders(id,public_token,first_name,last_name,payment_method,total_cents) VALUES(?,?,'Lia','Teste','cash',250)");
 for(let n=0;n<251;n++)add.run(crypto.randomUUID(),crypto.randomUUID());
 const rows=(await f.call('admin-orders',undefined,a)).data.orders;
 const tv=(await f.call('tv',undefined,null,'GET',{'X-TV-Code':f.env.TV_PASSCODE})).data.orders;
 assert.equal(rows.length,251);assert.deepEqual(rows.map(o=>o.id),tv.map(o=>o.id));
 const start=(t,i)=>f.call('admin-order-action',{id:rows[i].id,action:'status',value:'preparing'},t);
 assert.equal((await f.call('admin-solo',{enabled:true},a,'PATCH')).status,200);
 assert.equal((await f.call('admin-orders',undefined,b)).data.solo,true);
 assert.equal((await start(a,0)).status,200);assert.equal((await start(b,1)).status,409);
 assert.equal((await f.call('admin-solo',{enabled:false},a,'PATCH')).status,200);
 assert.equal((await start(b,1)).status,200);
});
test('Caixa • 501 vendas, virada, CSV integral, fechamento com conferência e sem repetição',async()=>{
 const f=setup(),t=await login(f);
 const ms=Date.now()-2*86400000;
 const day=new Date(ms).toISOString().slice(0,10);
 const at=new Date(Date.parse(day+'T22:15:00-03:00')).toISOString();
 const add=f.sql.prepare("INSERT INTO orders(id,public_token,first_name,last_name,payment_method,total_cents,status,payment_status,paid_at) VALUES(?,?,'Lia','Teste','card',250,'delivered','paid',?)");
 for(let n=0;n<501;n++)add.run(crypto.randomUUID(),crypto.randomUUID(),at);
 const report=async()=> (await f.call('admin-cash&day='+day,undefined,t)).data;
 const today=await f.call('admin-cash',undefined,t);
 assert.ok(today.data.open_days.includes(day));assert.equal(today.data.paid_count,0);
 const r=await report();
 assert.equal(r.transactions.length,501);assert.equal(r.total_cents,125250);assert.equal(r.truncated,false);
 const close=snapshot=>f.call('admin-cash-archive',{day,kind:'closed',confirmation:'FECHAR',snapshot},t);
 assert.equal((await close({...r.snapshot,count:500})).status,409);
 const closed=await close(r.snapshot);
 assert.equal(closed.status,200);assert.equal(closed.data.count,501);
 assert.equal((await close(r.snapshot)).status,409);assert.equal((await report()).paid_count,0);
 const csv=(await f.call('admin-cash-report',{id:closed.data.batch_id},t)).data;
 assert.equal(csv.transactions.length,501);assert.equal(csv.day,day);
});
test('Catálogo • cache de preparação preserva preço e estoque em tempo real',async()=>{
 const f=setup();await f.call('catalog');
 let count=0;const original=f.env.DB.prepare;
 f.env.DB.prepare=q=>{count++;return original(q)};
 f.sql.exec("UPDATE products SET stock=19,price_cents=499 WHERE id='produto-061'");
 const r=(await f.call('catalog')).data;
 const p=r.products.find(p=>p.id==='produto-061');
 assert.equal(p.stock,19);assert.equal(p.price_cents,499);
 assert.ok(count<12,'consultas após a primeira leitura: '+count);
 assert.deepEqual(r.payment_methods,['cash','card']);
});

async function exchangeCase(){
 const f=setup(),token=await login(f);
 f.sql.exec("UPDATE store_settings SET accepting_orders=1;INSERT INTO products(id,name,category,price_cents,stock,active) VALUES('produto-900','Suco','Diversos',300,4,1)");
 const created=await f.call('create-order',payload());
 assert.equal(created.status,201,JSON.stringify(created.data));
 const {id,token:secret}=created.data.order;
 const get=async()=>(await f.call('admin-orders',undefined,token)).data.orders[0];
 const line=(await get()).order_items.find(i=>i.product_id==='produto-061');
 const proposal={id,line_id:line.line_id,product_id:'produto-900',total:4800,name:'Suco',pause:true};
 const offer=async(data={})=>f.call('admin-exchange',{...proposal,...data},token);
 const respond=(offer_id,answer='accept',key=secret)=>f.call('answer-exchange',{id,token:key,offer_id,answer});
 const track=async()=>(await f.call('track',{id,token:secret})).data.order;
 const stock=id=>f.sql.prepare('SELECT stock FROM products WHERE id=?').get(id).stock;
 return {f,token,id,secret,get,proposal,offer,respond,track,stock};
}
test('Troca com autorização preserva total até o aceite e só movimenta estoque uma vez',async()=>{
 const {f,token,id,proposal,offer,respond,track,get,stock}=await exchangeCase();
 assert.equal((await f.call('admin-exchange',proposal)).status,401);
 f.sql.exec("UPDATE orders SET created_at=datetime('now','-1 day')");
 const x=await offer();assert.equal(x.status,200,JSON.stringify(x.data));
 const key=x.data.offer_id;
 assert.equal((await track()).total_cents,4750);assert.equal(stock('produto-900'),4);
 assert.equal((await get()).exchange.state,'waiting');
 assert.equal((await offer()).status,409);
 assert.equal((await respond(key,'accept',crypto.randomUUID())).status,404);
 assert.equal((await f.call('admin-order-action',{id,action:'status',value:'ready'},token)).status,409);
 assert.equal((await respond(key)).status,200);assert.equal((await respond(key)).status,200);
 assert.equal((await track()).total_cents,4800);assert.equal((await get()).exchange.state,'accepted');
 assert.equal(stock('produto-061'),10);assert.equal(stock('produto-900'),3);
 assert.equal((await f.call('admin-cancel',{id},token)).status,200);assert.equal(stock('produto-900'),4);assert.equal(stock('produto-061'),10);
 assert.equal((await track()).exchange,null);
});
test('Recusa exige outra sugestão, invalida resposta antiga e preserva a venda original',async()=>{
 const {f,token,id,offer,respond,track}=await exchangeCase();
 const a=(await offer()).data.offer_id;
 assert.equal((await respond(a,'decline')).status,200);assert.equal((await track()).exchange.state,'declined');
 assert.equal((await f.call('admin-order-action',{id,action:'paid'},token)).status,409);
 const b=(await offer()).data.offer_id;assert.ok(b&&b!==a);
 assert.equal((await respond(a)).status,409);
 f.sql.exec("UPDATE products SET price_cents=400 WHERE id='produto-900'");
 assert.equal((await respond(b)).status,409);assert.equal((await track()).total_cents,4750);
 await f.call('admin-cancel',{id},token);assert.equal((await respond(b)).status,409);
});
test('A troca respeita a última unidade, o pagamento e o catálogo público',async()=>{
 const {f,id,token,stock,offer,respond,track}=await exchangeCase();
 assert.equal((await offer({product_id:'interno-864'})).status,409);
 const key=(await offer()).data.offer_id;
 f.hook(()=>f.sql.exec("UPDATE products SET stock=0 WHERE id='produto-900'"));
 assert.equal((await respond(key)).status,409);assert.equal((await track()).total_cents,4750);
 assert.equal(stock('produto-061'),9);assert.equal((await track()).exchange.state,'waiting');
 const second=await exchangeCase();
 await second.f.call('admin-order-action',{id:second.id,action:'paid'},second.token);
 assert.equal((await second.offer()).status,409);
});
test('Substituir dose durante preparo devolve gelo e energético e atualiza a maioridade',async()=>{
 const {f,id,token,get,offer,respond,track}=await exchangeCase();
 assert.equal((await f.call('admin-order-action',{id,action:'status',value:'preparing'},token)).status,200);
 const line=(await get()).order_items.find(r=>r.ice_option_id);
 const x=await offer({line_id:line.line_id,total:550});
 assert.equal(x.status,200);assert.equal((await respond(x.data.offer_id)).status,200);
 assert.equal((await track()).total_cents,550);assert.equal((await get()).age_required,false);
 assert.equal(f.sql.prepare("SELECT SUM(stock) n FROM drink_options WHERE id IN ('ice-1','energy-1')").get().n,10);
});
test('Troca envia aviso separado e preserva o aviso de retirada',async()=>{
 const {f,id,offer,respond}=await exchangeCase(),x=await offer();
 const {sub}=await testSubscription();
 await bindPush(f.env.DB,id,sub);
 let sent=0;
 const send=async()=>{sent++;return new Response(null,{status:201})};
 const notify=()=>notifyExchange(f.env.DB,id,x.data.offer_id,'https://test.local',send);
 assert.equal(await notify(),true);
 assert.equal(f.sql.prepare('SELECT sent_at FROM order_push WHERE order_id=?').get(id).sent_at,null);
 await respond(x.data.offer_id);
 assert.equal(await notify(),false);
 assert.equal(sent,1);
});
