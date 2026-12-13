// Group message text search: searches body and voice transcript_text in D1,
// membership-gated, escapes LIKE wildcards, excludes bot_thinking/bot_error,
// newest-first with cursor pagination.
//
// Run:  node test-group-message-search.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './index.js';

function database(schema) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  return {
    db,
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...values) {
          return {
            first: async () => statement.get(...values),
            all: async () => ({ results: statement.all(...values) }),
            run: () => {
              const result = statement.run(...values);
              return { meta: { last_row_id: Number(result.lastInsertRowid) } };
            },
          };
        },
      };
    },
  };
}

const chat = database(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
try { chat.db.exec('ALTER TABLE group_messages ADD COLUMN sender_avatar_url TEXT;'); } catch {}
try { chat.db.exec('ALTER TABLE group_messages ADD COLUMN sender_name TEXT;'); } catch {}
chat.db.exec(`
  INSERT INTO groups(id,name,created_by,created_at,updated_at) VALUES
    ('g1','Alpha','tor',1,1),
    ('g2','Beta','tor',1,1);
  INSERT INTO group_members(group_id,user_id,role,joined_at) VALUES
    ('g1','tor','owner',1),
    ('g1','inger','member',1),
    ('g2','tor','owner',1);
  INSERT INTO group_messages(group_id,user_id,body,created_at,message_type) VALUES
    ('g1','tor','First coffee meeting tomorrow',100,'text'),
    ('g1','inger','Sounds great, bring 100% arabica',200,'text'),
    ('g1','tor','Thinking about coffee...',300,'bot_thinking'),
    ('g1','tor','Coffee error occurred',400,'bot_error'),
    ('g1','inger','Voice note',500,'voice'),
    ('g1','tor','Third COFFEE update',600,'text'),
    ('g2','tor','Secret coffee in Beta',700,'text');
  UPDATE group_messages SET transcript_text = 'Let us discuss coffee beans' WHERE created_at = 500;
`);

const env = {
  CHAT_DB: chat,
  SMS_WORKER: {
    fetch: async () => Response.json({ success: true, role: 'User' }),
  },
};

const search = (groupId, user, params) => {
  const qs = new URLSearchParams({ user_id: user, phone: '123', ...params }).toString();
  const req = new Request(`https://group-chat-worker.example/groups/${groupId}/messages/search?${qs}`, { method: 'GET' });
  return worker.fetch(req, env, {});
};
const json = async res => ({ status: res.status, ...(await res.json()) });

// Validation & auth
assert.equal((await search('g1', 'tor', {})).status, 400, 'missing q returns 400');
assert.equal((await search('g1', 'tor', { q: '   ' })).status, 400, 'blank q returns 400');
assert.equal((await search('g1', 'outsider', { q: 'coffee' })).status, 403, 'non-member returns 403');

// Case-insensitive match on body + transcript_text, excluding bot_thinking/bot_error and other groups
const r1 = await json(await search('g1', 'inger', { q: 'coffee' }));
assert.equal(r1.status, 200);
assert.equal(r1.success, true);
assert.equal(r1.query, 'coffee');
assert.equal(r1.messages.length, 3, 'matches 2 text messages + 1 voice transcript, excludes bot_thinking/bot_error/g2');
assert.deepEqual(
  r1.messages.map(m => m.created_at),
  [600, 500, 100],
  'newest-first ordering'
);
assert.equal(r1.paging.has_more, false);

// Pagination: limit=2 then before=next_before
const p1 = await json(await search('g1', 'tor', { q: 'coffee', limit: '2' }));
assert.equal(p1.messages.length, 2);
assert.equal(p1.paging.has_more, true);
assert.equal(p1.paging.next_before, p1.messages[1].id);

const p2 = await json(await search('g1', 'tor', { q: 'coffee', limit: '2', before: String(p1.paging.next_before) }));
assert.equal(p2.messages.length, 1);
assert.equal(p2.messages[0].created_at, 100);
assert.equal(p2.paging.has_more, false);

// LIKE wildcard escaping: '%' matches literally, not every message
const pct = await json(await search('g1', 'tor', { q: '100%' }));
assert.equal(pct.messages.length, 1);
assert.equal(pct.messages[0].created_at, 200);

const barePct = await json(await search('g1', 'tor', { q: '%' }));
assert.equal(barePct.messages.length, 1, 'bare % does not match messages without literal %');

console.log('PASS group message search: auth, validation, body+transcript match, bot status exclusion, group isolation, wildcard escaping, cursor pagination');
