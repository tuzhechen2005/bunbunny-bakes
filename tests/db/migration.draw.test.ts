import { readdirSync, readFileSync } from 'node:fs';
import { Client } from 'pg';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { databaseName, testDirectDatabaseUrl } from './testDbUrl';
const migration='20261129120000_thanksgiving_draw';
const base=testDirectDatabaseUrl();
const name=`${databaseName(base)}_migration_test`;
const url=new URL(base);url.pathname=`/${name}`;
const sql=(m:string)=>readFileSync(`prisma/migrations/${m}/migration.sql`,'utf8');
let client:Client;
beforeAll(async()=>{
 const admin=new Client({connectionString:base});await admin.connect();await admin.query(`DROP DATABASE IF EXISTS "${name}"`);await admin.query(`CREATE DATABASE "${name}"`);await admin.end();
 client=new Client({connectionString:url.toString()});await client.connect();
 for(const m of readdirSync('prisma/migrations').filter(m=>/^\d{14}_/.test(m)&&m<migration).sort())await client.query(sql(m));
});
afterAll(async()=>{await client?.end();const admin=new Client({connectionString:base});await admin.connect();await admin.query(`DROP DATABASE IF EXISTS "${name}"`);await admin.end();});
it('preserves legacy money, seeds defaults, and keeps gifted/bought line identities separate',async()=>{
 const p=(await client.query(`INSERT INTO "Product" (id,name,"unitPriceCents","capacityMode","dailyLimit") VALUES (gen_random_uuid(),'奶酥红豆包',249,'INDEPENDENT',24) RETURNING id`)).rows[0].id;
 await client.query(`INSERT INTO "OpenDate" (date) VALUES ('2026-12-03')`);
 const o=(await client.query(`INSERT INTO "Order" (id,"pickupDate",seq,"orderNo","viewToken","wechatId",fulfillment,"subtotalCents","deliveryFeeCents","totalCents","cutoffAt",source) VALUES (gen_random_uuid(),'2026-12-03',1,'1203-001','legacy-token','wx','PICKUP',249,0,249,'2026-12-03T02:00Z','WEB') RETURNING id`)).rows[0].id;
 await client.query(`INSERT INTO "Product" (id,name,"unitPriceCents","capacityMode","dailyLimit") VALUES (gen_random_uuid(),'迷你巴斯克',249,'INDEPENDENT',24)`);
 await client.query(sql(migration));
 expect((await client.query(`SELECT enabled FROM "DrawCampaign"`)).rows[0].enabled).toBe(false);
 expect((await client.query(`SELECT active FROM "DrawPrize" WHERE sort=7`)).rows[0].active).toBe(false);
 expect((await client.query(`SELECT "subtotalCents","totalCents","discountCents","couponId",status FROM "Order" WHERE id=$1`,[o])).rows[0]).toEqual({subtotalCents:249,totalCents:249,discountCents:0,couponId:null,status:'NEW'});
 const prizes=(await client.query(`SELECT label,weight,cap,active,"thresholdCents" FROM "DrawPrize" ORDER BY sort`)).rows;
 expect(prizes.map(p=>p.weight)).toEqual([23,22,18,14,8,8,6,1]);expect(prizes[5].active).toBe(true);expect(prizes[6].active).toBe(false);expect(prizes[7].thresholdCents).toBe(2000);
 for(const gift of [false,true])await client.query(`INSERT INTO "OrderItem" (id,"orderId","productId","nameSnapshot",qty,"unitPriceCents","bundleSize","lineTotalCents","isGift") VALUES (gen_random_uuid(),$1,$2,'test',1,$3,1,$3,$4)`,[o,p,gift?0:249,gift]);
 expect((await client.query(`SELECT count(*)::int n FROM "OrderItem"`)).rows[0].n).toBe(2);
 await expect(client.query(`UPDATE "DrawPrize" SET awarded=41 WHERE cap=40`)).rejects.toThrow();
 await expect(client.query(`UPDATE "OrderItem" SET "lineTotalCents"=1 WHERE "isGift"`)).rejects.toThrow();
});

it('seed resolves Basque only by exact product name',async()=>{
 await client.query(`INSERT INTO "Product" (id,name,"unitPriceCents","capacityMode","dailyLimit") VALUES (gen_random_uuid(),'巴斯克蛋糕',249,'INDEPENDENT',24)`);
 await client.query(`DELETE FROM "DrawPrize"`);
 const seed=sql(migration).slice(sql(migration).indexOf('INSERT INTO "DrawPrize" (id,label,kind,"productId"'));
 await client.query(seed);
 expect((await client.query(`SELECT p.name,d.active FROM "DrawPrize" d JOIN "Product" p ON p.id=d."productId" WHERE d.sort=7`)).rows[0]).toEqual({name:'巴斯克蛋糕',active:true});
});
