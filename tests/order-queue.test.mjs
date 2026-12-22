import test from 'node:test';import assert from 'node:assert/strict';
import {orderedQueue,nextOrder,queueSearch,needsPreparation,tvQueue,stablePage,orderVoiceKey,soloQueue,soloEligible} from '../public/js/order-queue.js';
const make=(i,status='received')=>({id:'p'+i,order_no:i,number:i,first_name:'Cliente '+i,last_name:'Teste',created_at:new Date(1700000000000+i*1000).toISOString(),status,order_items:[{category:'Cervejas',quantity:1}]});
test('30 pedidos: sequência permanece pela chegada mesmo adiantando um pedido',()=>{const rows=Array.from({length:30},(_,i)=>make(i+1)).reverse();rows.find(o=>o.id==='p10').status='ready';const sorted=orderedQueue(rows);assert.deepEqual(sorted.map(o=>o.number),Array.from({length:30},(_,i)=>i+1));assert.equal(nextOrder(sorted).id,'p1');assert.equal(queueSearch(sorted,'ready','010')[0].id,'p10');assert.equal(needsPreparation(rows[0]),false);assert.equal(needsPreparation({order_items:[{category:'Batidas'},{category:'Cervejas'}]}),true);});
test('TV: 30 pedidos, novas entradas não trocam página, ciclo mostra todos sem duplicar',()=>{const rows=Array.from({length:30},(_,i)=>make(i+1));let page=stablePage(rows);assert.deepEqual(page,rows.slice(0,6).map(o=>o.id));assert.deepEqual(stablePage([...rows,make(31)],page),page);const seen=new Set();for(let i=0;i<5;i++){assert.equal(new Set(page).size,6);page.forEach(x=>seen.add(x));page=stablePage(rows,page,true);}assert.equal(seen.size,30);assert.deepEqual(page,rows.slice(0,6).map(o=>o.id));});
test('TV: pedido adiantado entra em prontos, entregue desaparece, voz tem chave por etapa',()=>{const rows=Array.from({length:30},(_,i)=>make(i+1));let p=stablePage(rows);rows[2].status='ready';rows[2].ready_at=rows[2].created_at;rows[4].status='delivered';const lanes=tvQueue(rows);const updated=stablePage(lanes.working,p);assert.ok(!updated.includes('p3')&&!updated.includes('p5'));assert.ok(updated.includes('p1'));assert.deepEqual(stablePage(lanes.ready),['p3']);assert.notEqual(orderVoiceKey(rows[2]),orderVoiceKey({...rows[2],status:'preparing'}));});

test('solo resumes prep, keeps pickup separate and skips unconfirmed online payment',()=>{
 const rows=[{...make(1),payment_method:'pix',payment_status:'pending'},{...make(2,'ready'),payment_method:'card'},{...make(3),payment_method:'cash'},{...make(4,'preparing'),payment_method:'card'},{...make(5),payment_method:'pix',payment_status:'paid'}];
 let s=soloQueue(rows);assert.equal(s.current.id,'p4');assert.equal(s.next.id,'p3');assert.deepEqual(s.ready.map(o=>o.id),['p2']);assert.deepEqual(s.blocked.map(o=>o.id),['p1']);assert.equal(soloEligible(rows[0]),false);
 rows[3].status='ready';s=soloQueue(rows);assert.equal(s.current.id,'p3');assert.equal(s.next.id,'p5');assert.equal(s.ready.length,2);
 rows[2].status='preparing';assert.equal(soloQueue([...rows,{...make(6),payment_method:'cash'}]).current.id,'p3');
});

test('TV mantém ordem de chegada nos prontos, mesmo com preparo invertido e virada da numeração',()=>{
 const first={...make(1,'ready'),arrival_no:34,ready_at:make(10).created_at,number:34};
 const second={...make(2,'ready'),arrival_no:35,created_at:first.created_at,ready_at:make(3).created_at,number:1};
 assert.deepEqual(tvQueue([second,first]).ready.map(r=>r.id),['p1','p2']);
 const rows=Array.from({length:32},(_,i)=>make(i+1));
 const page=stablePage(rows,[],false,30),last=stablePage(rows,page,true,30);
 assert.deepEqual(last,['p31','p32']);assert.deepEqual(stablePage(rows,last,true,30),page);
 assert.deepEqual(stablePage(rows.slice(1),page,false,30),rows.slice(1,31).map(r=>r.id));
});
