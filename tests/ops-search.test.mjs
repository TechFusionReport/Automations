import assert from 'node:assert/strict';
import test from 'node:test';
import { handleOps } from '../src/ops/router.js';
import { CATALOG_PROPERTIES as P, CATALOG_STATUS as S } from '../src/utils/content-catalog.js';

const id = 'a'.repeat(32);
const db = 'b'.repeat(32);
const page = (status = S.pendingReview) => ({
  id, parent: { database_id: db }, created_time: '2026-01-01T00:00:00Z',
  properties: {
    [P.title]: { title: [{ plain_text: 'Prod Test' }] },
    [P.status]: { status: { name: status } },
    [P.seoScore]: { number: 83 },
  },
});

function get(path, client = {}, ok = true) {
  const env = { CONTENT_KV: { get: async () => JSON.stringify({ notion_database_id: db }) } };
  return handleOps(new Request('https://worker.example/ops/api/' + path), env, {}, {
    client, verify: async () => ({ ok, status: 403 }),
  });
}

test('queue combines filters and preserves pagination', async () => {
  let body;
  const res = await get('queue?q=+Prod+&sort=oldest&source=YouTube&cursor=' + id, {
    query: async (_, payload) => {
      body = payload;
      return { results: [page()], has_more: true, next_cursor: db };
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(body, {
    filter: { and: [
      { property: P.status, status: { equals: S.pendingReview } },
      { property: P.title, title: { contains: 'Prod' } },
      { property: P.source, multi_select: { contains: 'YouTube' } },
    ] },
    sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
    page_size: 50, start_cursor: id,
  });
  const data = await res.json();
  assert.equal(data.count, 1);
  assert.equal(data.items[0].title, 'Prod Test');
  assert.equal(data.hasMore, true);
  assert.equal(data.nextCursor, db);
});

test('queue defaults to newest and reports last page', async () => {
  let body;
  const res = await get('queue', { query: async (_, payload) => { body = payload; return {}; } });
  assert.equal(body.sorts[0].direction, 'descending');
  assert.deepEqual(await res.json(), { items: [], count: 0, hasMore: false, nextCursor: null });
});

test('title finder searches every status newest first and maps destinations', async () => {
  let body;
  const statuses = [S.pendingReview, S.draftGenerated, S.draftReview, S.draftApproval,
    S.publishedToGithub, S.errors, S.publishFailed, S.rejected, S.publishApproved];
  const res = await get('search?q=+Prod+', {
    query: async (_, payload) => { body = payload; return { results: statuses.map(page) }; },
  });
  assert.deepEqual(body, {
    filter: { property: P.title, title: { contains: 'Prod' } },
    sorts: [{ timestamp: 'created_time', direction: 'descending' }], page_size: 25,
  });
  const { items } = await res.json();
  assert.deepEqual(items.map(item => item.view),
    ['queue', 'drafts', 'drafts', 'drafts', 'published', 'errors', 'errors', 'errors', null]);
  assert.equal(items[0].seoScore, 83);
  assert.equal(items[0].createdTime, page().created_time);
  assert.equal(items.at(-1).notionUrl, 'https://www.notion.so/' + id);
});

for (const q of [id, 'https://www.notion.so/team/Prod-Test-' + id + '?pvs=4', 'https://notion.so/' + db + '?p=' + id]) {
  test('direct lookup for ' + q, async () => {
    let requested;
    const res = await get('search?q=' + encodeURIComponent(q), {
      retrieve: async value => { requested = value; return page(); },
    });
    assert.equal(requested, id);
    assert.equal((await res.json()).items[0].id, id);
  });
}

test('lookup excludes pages outside the catalog', async () => {
  const res = await get('search?q=' + id, { retrieve: async () => ({ ...page(), parent: { database_id: id } }) });
  assert.equal((await res.json()).count, 0);
});

test('rejects invalid filters before querying', async () => {
  for (const path of ['search', 'search?q=', 'search?q=+', 'search?q=' + 'x'.repeat(201),
    'queue?q=' + 'x'.repeat(201), 'queue?cursor=bad', 'queue?sort=other', 'queue?q=a&q=b',
    'search?q=test&cursor=' + id, 'queue?unknown=true']) {
    assert.equal((await get(path)).status, 400, path);
  }
});

test('Access gates both routes and allows verified reads', async () => {
  for (const path of ['queue', 'search?q=test']) {
    let called = false;
    const res = await get(path, { query: () => { called = true; } }, false);
    assert.equal(res.status, 403);
    assert.equal(called, false);
    const allowed = await get(path, { query: async () => ({ results: [page()] }) });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).items[0].id, id);
  }
});

test('source options come from the catalog schema', async () => {
  const res = await get('sources', { sources: async database => {
    assert.equal(database, db);
    return ['Video & audio', 'YouTube'];
  } });
  assert.deepEqual(await res.json(), { sources: ['Video & audio', 'YouTube'] });
});

test('missing Notion page returns no matches', async () => {
  const res = await get('search?q=' + id, {
    retrieve: async () => { throw Object.assign(new Error('missing'), { status: 404 }); },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { items: [], count: 0 });
});
