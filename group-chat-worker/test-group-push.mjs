import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import worker from './index.js';

const db = new DatabaseSync(':memory:');
for (const file of ['schema.sql', 'add-direct-chats.sql']) {
  db.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
}
db.exec(`
  INSERT INTO groups(id,name,created_by,created_at) VALUES ('team','Test','owner',1);
  INSERT INTO group_members(group_id,user_id,joined_at) VALUES ('team','owner',1),('team','member',1);
`);
let role = 'User';
const env = {
  CHAT_DB: {
    prepare(sql) {
      const statement = db.prepare(sql);
      return { bind: (...params) => ({
        first: async () => statement.get(...params),
        all: async () => ({results: statement.all(...params)}),
        run: async () => ({meta: {last_row_id: Number(statement.run(...params).lastInsertRowid)}}),
      })};
    },
  },
  SMS_WORKER: {fetch: async () => Response.json({role})},
  FCM_CLIENT_EMAIL: 'test@example.invalid',
  FCM_PROJECT_ID: 'test',
  FCM_PRIVATE_KEY: generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({format:'pem',type:'pkcs8'}),
};
let sent = [];
globalThis.fetch = async (url, init) => {
  if (url === 'https://oauth2.googleapis.com/token') return Response.json({access_token:'local',expires_in:3600});
  assert.equal(url,'https://fcm.googleapis.com/v1/projects/test/messages:send');
  sent.push(JSON.parse(init.body).message);
  return Response.json({name:'test'});
};
async function post(path, user_id, extra = {}) {
  const pending = [];
  sent = [];
  const req = new Request('https://test.invalid/' + path, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({user_id,phone:'00000000',body:'Test',...extra}),
  });
  const res = await worker.fetch(req,env,{waitUntil: p => pending.push(p)});
  await Promise.all(pending);
  return res.status;
}
for (const user of ['member','owner','outsider']) {
  assert.equal(await post('register-device',user,{platform:'web',fcm_token:'device-'+user}),200);
}
const route = 'groups/team/messages';
assert.equal(await post(route,'member'),201);
assert.deepEqual(sent.map(x => x.token),['device-owner']);
assert.equal(sent[0].data.group_id,'team');
assert.equal(await post(route,'outsider'),403);
assert.deepEqual(sent,[]);
db.exec('UPDATE groups SET posting_locked=1');
assert.equal(await post(route,'member'),403);
assert.deepEqual(sent,[]);
role = 'Superadmin';
assert.equal(await post(route,'owner'),201);
assert.deepEqual(sent.map(x => x.token),['device-member']);
db.exec('UPDATE groups SET notifications_muted=1');
assert.equal(await post(route,'owner'),201);
assert.deepEqual(sent,[]);
db.exec('UPDATE groups SET notifications_muted=0');
assert.equal(await post('unregister-device','member',{fcm_token:'device-member'}),200);
assert.equal(await post(route,'owner'),201);
assert.deepEqual(sent,[]);
console.log('Group push tests passed');
