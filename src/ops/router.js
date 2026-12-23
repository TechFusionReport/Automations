// /ops dashboard API router. Gates every request behind Cloudflare Access,
// then serves read views + gate actions over Content Catalog v2.
//
// Wired from src/index.js: requests to /ops/api/* are delegated here. Page IDs
// arrive in the POST body (the Worker's core Router is exact-match only).

import { verifyAccessRequest } from './access.js';
import {
  notionClient, queryBody, statusPatchBody, featuredPatchBody, richTextPatchBody,
  checkboxPatchBody, numberPatchBody, selectPatchBody,
  mapQueueItem, mapDraftItem, mapDraftDetail, mapBoardItem, mapErrorItem, mapArchiveItem,
  countsFromCache, COUNTED_STATUSES, IN_PIPELINE_STATUSES,
} from './notion.js';
import { CATALOG_PROPERTIES as P, CATALOG_STATUS as S } from '../utils/content-catalog.js';
import { generateKeyPointComparison } from './key-point-comparison.js';
import { buildCommandCenter } from './command-center.js';
import { buildObservability } from './observability.js';
import { buildLegacyMonitoring } from './legacy-monitoring.js';
import { readPublishPayload, readSignedReceipt, recordContentHash } from './receipts.js';
import { computeSeoScore, readSeoFields } from '../utils/seo-score.js';
import { hasReceiptKey, normalizePageId, receiptKey, signReceipt } from '../utils/ops-receipts.js';
import {
  buildEvidence, evidenceFromReceipt, isReauthorization, listRecentApprovals, readEvidence, writeEvidence,
  RECENT_LIMIT, RECENT_WINDOW_DAYS,
} from './approval-evidence.js';

const DEFAULT_DB = '1fbbd080-de92-8043-89aa-dc02853c15c7';
const SORT_CREATED_ASC = [{ timestamp: 'created_time', direction: 'ascending' }];
const SORT_PUBLISHED_DESC = [{ property: P.publishedDate, direction: 'descending' }];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    },
  });
}

async function getSecrets(env) {
  const raw = await env.CONTENT_KV.get('secrets');
  return raw ? JSON.parse(raw) : {};
}

// ── read views ───────────────────────────────────────────────────────────────
const SORT_CREATED_DESC = [{ timestamp: 'created_time', direction: 'descending' }];
const ERROR_STATUSES = [S.errors, S.transcriptionFailed, S.publishFailed, S.needsReReview, S.rejected];
const PAGE_ID = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

function readFilters(params, finder) {
  const allowed = finder ? ['q'] : ['q', 'sort', 'source', 'cursor'];
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) return null;
  }
  const title = params.get('q')?.trim();
  const sort = params.get('sort') ?? 'newest';
  const source = params.get('source')?.trim();
  const cursor = params.get('cursor');
  if ((finder || params.has('q')) && (!title || title.length > 200)) return null;
  if (!['newest', 'oldest'].includes(sort) || (cursor !== null && !PAGE_ID.test(cursor))) return null;
  if (params.has('source') && (!source || source.length > 200)) return null;
  return { title, source, cursor, sorts: sort === 'oldest' ? SORT_CREATED_ASC : SORT_CREATED_DESC };
}

async function listQueue(client, dbId, filters) {
  const data = await client.query(dbId, queryBody({ status: S.pendingReview, pageSize: 50, ...filters }));
  const items = (data.results || []).map(mapQueueItem);
  return { items, count: items.length, nextCursor: data.has_more ? data.next_cursor : null, hasMore: Boolean(data.has_more) };
}

function notionId(title) {
  if (PAGE_ID.test(title)) return title;
  if (!URL.canParse(title)) return null;
  const url = new URL(title);
  if (url.protocol !== 'https:' || !/(^|\.)notion\.(so|site|com)$/.test(url.hostname)) return null;
  const slug = url.pathname.split('/').filter(Boolean).pop() || '';
  const id = url.searchParams.get('p') || (PAGE_ID.test(slug) ? slug : slug.split('-').pop());
  return PAGE_ID.test(id) ? id : null;
}

function searchItem(page) {
  const draft = mapDraftItem(page);
  const { status, seoScore, createdTime } = draft;
  let view = null;
  let item = draft;
  if (status === S.pendingReview) {
    view = 'queue';
    item = mapQueueItem(page);
  } else if ([S.draftGenerated, S.draftReview, S.draftApproval].includes(status)) {
    view = 'drafts';
  } else if (status === S.publishedToGithub) {
    view = 'published';
    item = mapArchiveItem(page);
  } else if (ERROR_STATUSES.includes(status)) {
    view = 'errors';
    item = mapErrorItem(page);
  } else {
    item = { id: draft.id, title: draft.title, notionUrl: draft.notionUrl };
  }
  return { ...item, status, seoScore, createdTime, view };
}

async function searchRecords(client, dbId, title) {
  const id = notionId(title);
  let pages;
  if (id) {
    let page;
    try {
      page = await client.retrieve(id);
    } catch (error) {
      if (error.status === 404) return { items: [], count: 0 };
      throw error;
    }
    const parent = page.parent?.database_id;
    pages = parent && normalizePageId(parent) === normalizePageId(dbId) && !page.archived ? [page] : [];
  } else {
    const data = await client.query(dbId, queryBody({ title, sorts: SORT_CREATED_DESC, pageSize: 25 }));
    pages = data.results || [];
  }
  const items = pages.map(searchItem);
  return { items, count: items.length };
}

async function listDrafts(client, dbId, cursor, filters = {}) {
  const sortMap = {
    oldest: SORT_CREATED_ASC,
    newest: [{ timestamp: 'created_time', direction: 'descending' }],
    seoHigh: [{ property: P.seoScore, direction: 'descending' }],
    seoLow: [{ property: P.seoScore, direction: 'ascending' }],
  };
  const data = await client.query(dbId, queryBody({
    statuses: [S.draftGenerated, S.draftReview],
    sorts: sortMap[filters.sort] || SORT_CREATED_ASC,
    pageSize: 50,
    cursor,
    title: filters.title,
    category: filters.category,
    source: filters.source,
    featured: filters.featured,
  }));
  const items = (data.results || []).map(mapDraftItem);
  return {
    items,
    count: items.length,
    nextCursor: data.has_more ? data.next_cursor : null,
    hasMore: Boolean(data.has_more),
  };
}

async function listErrors(client, dbId, pageSize = 50) {
  const data = await client.query(dbId, queryBody({
    statuses: ERROR_STATUSES,
    pageSize,
  }));
  const items = (data.results || []).map(mapErrorItem);
  return { items, count: items.length };
}

const ACTION_PRIORITY = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });

function contentAction(item) {
  const base = {
    id: item.id,
    jobId: item.jobId,
    source: 'content',
    title: item.title || 'Untitled content item',
    status: item.status,
    notionUrl: item.notionUrl,
    attemptCount: item.attemptCount,
    retryDisposition: item.retryDisposition,
    reason: item.lastError || null,
  };
  if (item.status === S.pendingReview) {
    return { ...base, type: 'transcription-review', priority: 'high', targetView: 'queue', recommendedAction: 'Review source and approve or reject transcription' };
  }
  if ([S.draftGenerated, S.draftReview, S.draftApproval].includes(item.status)) {
    return { ...base, type: 'draft-review', priority: 'high', targetView: 'drafts', recommendedAction: 'Review the grounded draft and approve, revise, or reject' };
  }
  if (item.status === S.needsReReview) {
    return { ...base, type: 'quality-review', priority: 'critical', targetView: 'drafts', recommendedAction: 'Inspect the quality failure before re-authorizing processing' };
  }
  if (item.status === S.transcriptionFailed) {
    const human = item.retryDisposition === 'Human Review';
    return {
      ...base,
      type: 'transcription-failure',
      priority: human ? 'critical' : 'medium',
      targetView: 'errors',
      recommendedAction: human ? 'Inspect the error and re-authorize transcription' : 'Automatic retry is scheduled; inspect only if it persists',
      action: human ? 'approve-transcription' : null,
    };
  }
  if (item.status === S.publishFailed) {
    const human = item.retryDisposition === 'Human Review';
    return {
      ...base,
      type: 'publish-failure',
      priority: human ? 'critical' : 'medium',
      targetView: 'errors',
      recommendedAction: human ? 'Inspect the error and re-authorize publishing' : 'Automatic retry is scheduled; inspect only if it persists',
      action: human ? 'approve-publish' : null,
    };
  }
  if (item.status === S.errors) {
    return { ...base, type: 'automation-error', priority: 'critical', targetView: 'errors', recommendedAction: 'Inspect the latest automation error' };
  }
  return null;
}

export function normalizeActionQueue(contentItems = [], commandCenter = {}) {
  const actions = contentItems.map(contentAction).filter(Boolean);
  for (const item of commandCenter.attention || []) {
    actions.push({
      id: `${item.source}:${item.type}:${item.title}`,
      jobId: null,
      source: item.source,
      type: item.type,
      title: item.title,
      priority: item.type === 'health' ? 'critical' : item.type === 'draft-pr' ? 'medium' : 'high',
      reason: null,
      recommendedAction: item.type === 'health' ? 'Open the affected service and investigate' : 'Open the authoritative record',
      externalUrl: item.url,
      targetView: null,
      action: null,
    });
  }
  return actions.sort((a, b) =>
    ACTION_PRIORITY[a.priority] - ACTION_PRIORITY[b.priority]
    || a.title.localeCompare(b.title));
}

async function listActionQueue(env, secrets, client, dbId, now, deps = {}) {
  const statuses = [
    S.pendingReview, S.draftGenerated, S.draftReview, S.draftApproval,
    S.needsReReview, S.transcriptionFailed, S.publishFailed, S.errors,
  ];
  const [content, commandCenter] = await Promise.all([
    client.query(dbId, queryBody({ statuses, sorts: SORT_CREATED_ASC, pageSize: 100 })),
    (deps.commandCenter || buildCommandCenter)(env, secrets, { now }),
  ]);
  const contentItems = (content.results || []).map(mapErrorItem);
  const items = normalizeActionQueue(contentItems, commandCenter);
  return {
    generatedAt: new Date(now()).toISOString(),
    count: items.length,
    criticalCount: items.filter((item) => item.priority === 'critical').length,
    items,
  };
}

async function listArchive(client, dbId, cursor) {
  const data = await client.query(dbId, queryBody({ status: S.publishedToGithub, sorts: SORT_PUBLISHED_DESC, pageSize: 30, cursor }));
  return {
    items: (data.results || []).map(mapArchiveItem),
    nextCursor: data.has_more ? data.next_cursor : null,
    hasMore: Boolean(data.has_more),
  };
}

async function listBoard(env, dbId, client, ctx, now) {
  const { counts } = await countsFromCache(env, dbId, client, ctx, { now });
  const columns = [];
  for (const status of COUNTED_STATUSES) {
    const data = await client.query(dbId, queryBody({ status, pageSize: 8 }));
    columns.push({ status, count: counts[status] ?? (data.results || []).length, items: (data.results || []).map(mapBoardItem) });
  }
  return { columns };
}

// ── overview aggregation ─────────────────────────────────────────────────────
function agentStatus(hb, now) {
  if (!hb) return { status: 'idle', lastHeartbeat: null, throughput: 0 };
  const errored = Array.isArray(hb.errors) && hb.errors.length > 0;
  const ageMs = hb.timestamp ? now() - Date.parse(hb.timestamp) : Infinity;
  const fresh = ageMs < 45 * 60 * 1000;
  const status = errored ? 'degraded' : fresh ? 'running' : 'idle';
  return { status, lastHeartbeat: hb.timestamp || null, throughput: hb.processed || 0 };
}

async function oldestCreatedTime(client, dbId, statusFilter) {
  const data = await client.query(dbId, queryBody({ ...statusFilter, sorts: SORT_CREATED_ASC, pageSize: 1 }));
  return data.results?.[0]?.created_time || null;
}

async function readHeartbeat(env, key) {
  const raw = await env.CONTENT_KV.get(key);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

async function buildOverview(env, dbId, client, ctx, now) {
  // Core figure: per-status counts. If this fails, handleOps surfaces the 502
  // (the dashboard genuinely can't render without it).
  const { counts, cachedAt } = await countsFromCache(env, dbId, client, ctx, { now });
  const sum = (list) => list.reduce((n, s) => n + (counts[s] || 0), 0);

  // Non-core enrichments degrade gracefully: a failure (e.g. a wrong assumption
  // about a property type) records a warning instead of blanking the whole page.
  const warnings = [];
  const safe = async (label, fallback, fn) => {
    try { return await fn(); }
    catch (e) { warnings.push(`${label}: ${e.message}`); return fallback; }
  };

  const gate1Backlog = counts[S.pendingReview] || 0;
  const gate2Backlog = (counts[S.draftGenerated] || 0) + (counts[S.draftReview] || 0);
  const ageMs = (iso) => (iso ? now() - Date.parse(iso) : null);

  const gate1Oldest = gate1Backlog
    ? await safe('gate1 age', null, () => oldestCreatedTime(client, dbId, { status: S.pendingReview }))
    : null;
  const gate2Oldest = gate2Backlog
    ? await safe('gate2 age', null, () => oldestCreatedTime(client, dbId, { statuses: [S.draftGenerated, S.draftReview] }))
    : null;

  const [discovery, enhancement, publishing] = await Promise.all([
    readHeartbeat(env, 'last_discovery'),
    readHeartbeat(env, 'last_enhance_poll'),
    readHeartbeat(env, 'last_publish_poll'),
  ]);
  const agents = [
    { name: 'Discovery', ...agentStatus(discovery, now) },
    { name: 'Enhancement', ...agentStatus(enhancement, now) },
    { name: 'Publishing', ...agentStatus(publishing, now) },
  ];

  const recentData = await safe('recent published', { results: [] }, () =>
    client.query(dbId, queryBody({ status: S.publishedToGithub, sorts: SORT_PUBLISHED_DESC, pageSize: 5 })));
  const recentPublished = (recentData.results || []).map(mapArchiveItem);
  const publishedThisMonth = await safe('monthly published count', null, () =>
    countPublishedThisMonth(client, dbId, now));

  const errorsView = await safe('errors', { items: [] }, () => listErrors(client, dbId, 5));

  const publishedTotal = counts[S.publishedToGithub] || 0;
  // ⭐ Featured is assumed a checkbox; if it isn't, this degrades to null + warning.
  const featuredCount = await safe('featured count', null, () => countFeatured(client, dbId));

  const health = {
    api: 'ok',
    notion: warnings.length ? 'degraded' : 'ok',
    agents: agents.some((a) => a.status === 'degraded') ? 'degraded' : 'ok',
  };

  return {
    generatedAt: new Date(now()).toISOString(),
    countsCachedAt: cachedAt || null,
    counts,
    warnings,
    kpis: {
      inPipeline: sum(IN_PIPELINE_STATUSES),
      gate1Backlog,
      gate1OldestAgeMs: ageMs(gate1Oldest),
      gate2Backlog,
      gate2OldestAgeMs: ageMs(gate2Oldest),
      errorCount: sum([S.errors, S.transcriptionFailed, S.publishFailed, S.needsReReview]),
      rejectionCount: counts[S.rejected] || 0,
      publishedTotal,
      publishedThisMonth,
      featuredCount,
      featuredRate: (publishedTotal && featuredCount != null)
        ? Number((featuredCount / publishedTotal).toFixed(4))
        : null,
      // Deferred to v2 — need a per-transition event log (out of scope).
      avgWaitGate1: null,
      avgWaitGate2: null,
      automationSuccessRate: null,
      timeToPublishMs: null,
    },
    agents,
    recentPublished,
    errors: errorsView.items,
    health,
  };
}

// Count the complete UTC calendar month, independently of the recent-items list.
export async function countPublishedThisMonth(client, dbId, now = Date.now) {
  const d = new Date(now());
  const firstOfMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const nextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
  let count = 0;
  let cursor;
  do {
    const body = {
      filter: { and: [
        { property: P.status, status: { equals: S.publishedToGithub } },
        { property: P.publishedDate, date: { on_or_after: firstOfMonth } },
        { property: P.publishedDate, date: { before: nextMonth } },
      ] },
      page_size: 100,
    };
    if (cursor) body.start_cursor = cursor;
    const data = await client.query(dbId, body);
    count += (data.results || []).length;
    if (data.has_more && !data.next_cursor) throw new Error('Monthly count pagination cursor missing');
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return count;
}

// Count records flagged ⭐ Featured (checkbox). Featured items are few → cheap.
async function countFeatured(client, dbId) {
  let count = 0;
  let cursor;
  do {
    const body = { filter: { and: [
      { property: P.featured, checkbox: { equals: true } },
      { property: P.status, status: { equals: S.publishedToGithub } },
    ] }, page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const data = await client.query(dbId, body);
    count += (data.results || []).length;
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return count;
}

function withAudit(detail, actor, action, changes, note, timestamp = Date.now()) {
  const entry = `[${new Date(timestamp).toISOString()}] ${actor || 'unknown'} — ${action}${note ? ` — ${note}` : ''}`;
  const audit = [detail.reviewAuditLog, entry].filter(Boolean).join('\n').slice(-15000);
  return { ...changes, ...richTextPatchBody(P.reviewAuditLog, audit) };
}

async function auditedProperties(client, pageId, actor, action, changes = {}, note = '') {
  const detail = mapDraftDetail(await client.retrieve(pageId));
  return { detail, properties: withAudit(detail, actor, action, changes, note) };
}

const APPROVAL_GATES = new Map([
  ['/actions/approve-transcription', 1],
  ['/actions/approve-publish', 2],
]);
const REVOKES_PUBLISH = new Set(['/actions/save-draft', '/actions/return-revision', '/actions/reject']);
const RECEIPT_ACTIONS = new Set([...APPROVAL_GATES.keys(), ...REVOKES_PUBLISH, '/actions/bulk']);

async function revokeReceipts(env, pageId, reject) {
  await env.AGENT_STATE.delete(receiptKey(pageId, 2));
  if (reject) await env.AGENT_STATE.delete(receiptKey(pageId, 1));
}

// Approval writes keep the existing checkboxes and leave Status automation-owned.
const ACTION_STATUS = {
  '/actions/reject': S.rejected,
};

// Reset stale failure-tracking fields on (re-)approval so a record that previously
// failed gets a clean retry budget once a human re-authorizes it.
function failureMetadataReset() {
  return {
    ...numberPatchBody(P.attemptCount, 0),
    ...selectPatchBody(P.retryDisposition, null),
    ...richTextPatchBody(P.lastError, ''),
  };
}

function unsafeOpsAssetPath(path) {
  // Decode until stable so encoded traversal cannot reach the asset binding.
  try {
    while (true) {
      if (path.includes('..') || path.includes('\\')) return true;
      const decoded = decodeURIComponent(path);
      if (decoded === path) return false;
      path = decoded;
    }
  } catch {
    return true;
  }
}

async function serveOpsAsset(request, assets, url, rawPath) {
  if (unsafeOpsAssetPath(rawPath) || unsafeOpsAssetPath(url.pathname)) {
    return json({ error: 'invalid asset path' }, 400);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const response = json({ error: 'method not allowed' }, 405);
    response.headers.set('Allow', 'GET, HEAD');
    return response;
  }

  if (url.pathname === '/ops') {
    return new Response(null, {
      status: 308,
      headers: { Location: '/ops/', 'Cache-Control': 'private, no-store' },
    });
  }

  const path = url.pathname.slice('/ops'.length);
  url.pathname = path && path !== '/' ? path : '/index.html';
  url.search = '';
  const fetchAsset = () => assets.fetch(new Request(url, { method: request.method, redirect: 'manual' }));
  let response = await fetchAsset();

  // Workers' default HTML handling redirects /index.html to /. Resolve that
  // redirect inside the binding so /ops stays under the Access-gated prefix.
  if (url.pathname === '/index.html' && [301, 302, 307, 308].includes(response.status)) {
    const location = response.headers.get('Location');
    if (location && new URL(location, url).href === `${url.origin}/`) {
      url.pathname = '/';
      response = await fetchAsset();
    }
  }
  if ([301, 302, 307, 308].includes(response.status)) return json({ error: 'not found' }, 404);

  const output = new Response(request.method === 'HEAD' ? null : response.body, response);
  output.headers.set('Cache-Control', 'private, no-store');
  return output;
}

// ── entry ────────────────────────────────────────────────────────────────────
export async function handleOps(request, env, ctx = {}, deps = {}) {
  const url = new URL(request.url);
  const apiRequest = url.pathname.startsWith('/ops/api/');
  const isAssetRoute = path => (path === '/ops' || path.startsWith('/ops/')) && !path.startsWith('/ops/api/');
  const rawPath = env.ASSETS
    ? request.url.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+([^?#]*)/i)?.[1] || url.pathname
    : url.pathname;
  const assetRequest = env.ASSETS && (isAssetRoute(url.pathname) || isAssetRoute(rawPath));
  if (!apiRequest && !assetRequest) return null;

  const verify = deps.verify || verifyAccessRequest;
  const now = deps.now || Date.now;
  const sub = url.pathname.slice('/ops/api'.length); // e.g. '/overview'

  const auth = await verify(request, env);
  if (!auth.ok) return json({ error: auth.error }, auth.status || 403);
  if (assetRequest) return serveOpsAsset(request, env.ASSETS, url, rawPath);

  if (request.method === 'GET' && sub === '/config') {
    return json({
      environment: env.OPS_ENV_LABEL || 'UNKNOWN',
      siteUrl: env.OPS_SITE_URL?.startsWith('https://') ? env.OPS_SITE_URL : null,
    });
  }

  try {
    const secrets = await getSecrets(env);
    const token = secrets.notion_token || env.NOTION_TOKEN;
    const dbId = secrets.notion_database_id || DEFAULT_DB;
    const client = deps.client || notionClient(token, {});

    if (request.method === 'GET') {
      if (sub.startsWith('/drafts/')) {
        const pageId = sub.slice('/drafts/'.length);
        if (!/^[0-9a-f-]{32,36}$/i.test(pageId)) return json({ error: 'invalid pageId' }, 400);
        return json(mapDraftDetail(await client.retrieve(pageId)));
      }
      switch (sub) {
        case '/overview': return json(await buildOverview(env, dbId, client, ctx, now));
        case '/command-center': return json(await (deps.commandCenter || buildCommandCenter)(env, secrets, { now }));
        case '/attention': return json(await listActionQueue(env, secrets, client, dbId, now, deps));
        case '/observability': return json(await (deps.observability || buildObservability)(env, secrets, { now }));
        case '/legacy-monitoring': return json(await (deps.legacyMonitoring || buildLegacyMonitoring)(env, secrets, { now }));
        case '/sources': return json({ sources: await client.sources(dbId) });
        case '/queue':
        case '/search': {
          const finder = sub === '/search';
          const filters = readFilters(url.searchParams, finder);
          if (!filters) return json({ error: 'Invalid search parameters' }, 400);
          return json(finder ? await searchRecords(client, dbId, filters.title) : await listQueue(client, dbId, filters));
        }
        case '/drafts': return json(await listDrafts(client, dbId, url.searchParams.get('cursor'), {
          title: url.searchParams.get('q') || '',
          category: url.searchParams.get('category') || '',
          source: url.searchParams.get('source') || '',
          featured: url.searchParams.has('featured') ? url.searchParams.get('featured') === 'true' : undefined,
          sort: url.searchParams.get('sort') || 'oldest',
        }));
        case '/board': return json(await listBoard(env, dbId, client, ctx, now));
        case '/errors': return json(await listErrors(client, dbId));
        case '/archive': return json(await listArchive(client, dbId, url.searchParams.get('cursor')));
        case '/approvals/recent': {
          if (!env.AGENT_STATE?.list) return json({ error: 'Approval evidence unavailable' }, 503);
          const gates = [];
          for (const gate of [1, 2]) gates.push(await listRecentApprovals(env, client, gate, { now }));
          return json({
            generatedAt: new Date(now()).toISOString(),
            windowDays: RECENT_WINDOW_DAYS,
            limit: RECENT_LIMIT,
            gates,
          });
        }
        default: return json({ error: 'not found' }, 404);
      }
    }

    if (request.method === 'POST' && sub.startsWith('/actions/')) {
      const body = await request.json().catch(() => ({}));
      const pageId = body.pageId;
      const actor = auth.email || auth.sub || 'access-user';
      const validId = (id) => /^[0-9a-f-]{32,36}$/i.test(String(id || ''));

      if (sub === '/actions/bulk') {
        const ids = Array.isArray(body.pageIds) ? [...new Set(body.pageIds)].filter(validId).slice(0, 25) : [];
        const allowed = { feature: true, unfeature: false, reject: S.rejected, revision: S.draftReview };
        if (!ids.length) return json({ error: '1–25 valid pageIds required' }, 400);
        if (!(body.action in allowed)) return json({ error: 'Bulk publishing is not allowed' }, 400);
        for (const id of ids) {
          const change = ['feature', 'unfeature'].includes(body.action)
            ? featuredPatchBody(allowed[body.action])
            : statusPatchBody(allowed[body.action]);
          const audited = await auditedProperties(client, id, actor, `bulk:${body.action}`, change, body.note);
          if (body.action === 'reject' || body.action === 'revision') {
            await revokeReceipts(env, id, body.action === 'reject');
          }
          await client.patch(id, audited.properties);
        }
        return json({ ok: true, updated: ids.length, message: `${ids.length} records updated` });
      }

      if (!validId(pageId)) return json({ error: 'valid pageId required' }, 400);

      if (sub === '/actions/generate-comparison') {
        const { detail } = await auditedProperties(client, pageId, actor, 'generate comparison');
        const comparison = await generateKeyPointComparison(env, detail.transcript, detail.blogDraft);
        const changes = {
          ...richTextPatchBody(P.keyPointComparison, comparison),
          [P.comparisonGeneratedAt]: { date: { start: new Date().toISOString() } },
        };
        const audited = await auditedProperties(client, pageId, actor, 'comparison generated', changes);
        await client.patch(pageId, audited.properties);
        return json({ ok: true, comparison, generatedAt: new Date().toISOString(), message: 'Comparison generated' });
      }

      if ((APPROVAL_GATES.has(sub) || REVOKES_PUBLISH.has(sub)) && !normalizePageId(pageId)) {
        return json({ error: 'valid pageId required' }, 400);
      }

      if (sub === '/actions/save-draft') {
        const changes = {
          ...richTextPatchBody(P.blogDraft, body.blogDraft),
          ...richTextPatchBody(P.reviewerNotes, body.reviewerNotes),
        };
        const audited = await auditedProperties(client, pageId, actor, 'draft saved', changes, body.note);
        await revokeReceipts(env, pageId, false);
        await client.patch(pageId, audited.properties);
        return json({ ok: true, message: 'Draft and review notes saved' });
      }

      let changes;
      const action = sub.slice('/actions/'.length);
      const gate = APPROVAL_GATES.get(sub);
      if (sub === '/actions/toggle-featured') {
        changes = featuredPatchBody(body.value === true);
      } else if (sub === '/actions/approve-transcription') {
        changes = {
          ...checkboxPatchBody(P.approvedForTranscription, true),
          [P.transcriptionApprovedAt]: { date: { start: new Date(now()).toISOString() } },
          ...failureMetadataReset(),
        };
      } else if (sub === '/actions/approve-publish') {
        changes = {
          ...checkboxPatchBody(P.publishToGithub, true),
          ...failureMetadataReset(),
        };
      } else if (sub === '/actions/reject') {
        // Terminal human decision — the deliberate exception to "Status is
        // automation-owned." Clears both authorization checkboxes so neither n8n
        // workflow can re-pick the record up, and marks Retry Disposition 'Terminal'
        // so the recovery workflow's guard leaves it alone rather than seeing blank.
        changes = {
          ...statusPatchBody(S.rejected),
          ...checkboxPatchBody(P.approvedForTranscription, false),
          ...checkboxPatchBody(P.publishToGithub, false),
          ...selectPatchBody(P.retryDisposition, 'Terminal'),
        };
      } else {
        const nextStatus = ACTION_STATUS[sub] || (sub === '/actions/return-revision' ? S.draftReview : null);
        if (!nextStatus) return json({ error: 'not found' }, 404);
        changes = statusPatchBody(nextStatus);
      }
      if (body.reviewerNotes != null) changes = { ...changes, ...richTextPatchBody(P.reviewerNotes, body.reviewerNotes) };
      if (gate) {
        if (!hasReceiptKey(env.OPS_RECEIPT_KEY) || !env.AGENT_STATE) {
          return json({ error: 'Receipt service unavailable' }, 503);
        }
        if (typeof auth.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(auth.email)) {
          return json({ error: 'Approver email required' }, 403);
        }
        // Drafting changes the payload after gate 1. Check its signature and
        // page/gate binding here; gate 2 binds the new publish payload.
        if (gate === 2 && !await readSignedReceipt(env, pageId, 1)) {
          return json({ error: 'A valid gate-1 receipt is required' }, 409);
        }
        const page = await client.retrieve(pageId);
        if (normalizePageId(page?.id) !== normalizePageId(pageId)) {
          return json({ error: 'Receipt service unavailable' }, 502);
        }
        // Idempotent approve: a valid receipt for this gate means the click already
        // landed, so return its evidence without re-signing or re-ticking. A record
        // in the gate's failure status is a deliberate re-authorization and proceeds.
        const detail = mapDraftDetail(page);
        const existing = await readSignedReceipt(env, pageId, gate);
        if (existing && !isReauthorization(gate, detail.status)) {
          const evidence = await readEvidence(env, gate, pageId) || evidenceFromReceipt(existing);
          return json({ ok: true, pageId, alreadyApproved: true, evidence, message: 'Already approved' });
        }
        // n8n drafts only pending records with an empty Blog Draft property.
        // Gate 1 advances pending records that already have a draft.
        const advanceDraft = gate === 1 && detail.status === S.pendingReview && detail.blogDraft.trim() !== '';
        if (advanceDraft) changes = { ...changes, ...statusPatchBody(S.draftReview) };
        const payload = gate === 2 ? await readPublishPayload(client, page) : undefined;
        if (payload) {
          const { score } = computeSeoScore(readSeoFields(page.properties || {}, payload.content));
          await client.patch(pageId, numberPatchBody(P.seoScore, score));
        }
        const contentHash = await recordContentHash(client, page, payload);
        const issuedAt = now();
        const receipt = await signReceipt(env.OPS_RECEIPT_KEY, {
          pageId, gate, approver: auth.email, contentHash, issuedAt,
        });
        let auditAction = `${action} (receipt ${receipt.signature.slice(0, 8)})`;
        if (advanceDraft) auditAction += ` — ${detail.status} → ${S.draftReview}`;
        const properties = withAudit(detail, actor, auditAction, changes, body.note, issuedAt);
        await client.patch(pageId, properties);
        await env.AGENT_STATE.put(receiptKey(pageId, gate), JSON.stringify(receipt));
        const evidence = buildEvidence({ gate, pageId, approver: auth.email, approvedAt: issuedAt });
        await writeEvidence(env, evidence, { warn: deps.warn });
        return json({ ok: true, pageId, alreadyApproved: false, evidence, message: 'Review decision saved' });
      } else {
        const audited = await auditedProperties(client, pageId, actor, action, changes, body.note);
        if (REVOKES_PUBLISH.has(sub)) await revokeReceipts(env, pageId, sub === '/actions/reject');
        await client.patch(pageId, audited.properties);
      }
      return json({ ok: true, pageId, message: 'Review decision saved' });
    }

    return json({ error: 'not found' }, 404);
  } catch (e) {
    if (RECEIPT_ACTIONS.has(sub)) return json({ error: 'Review decision could not be saved' }, 502);
    // Surface Notion/other failures inline — never swallow (Agents.md rule).
    return json({ error: e.message }, 502);
  }
}
