import assert from 'assert';
import { DatabaseSync } from 'node:sqlite';
import { onRequest } from '../functions/api/[[route]]';
import { resetDbInitStateForTest, saveAccount, saveEmails } from '../functions/api/db';
import { createJwtToken } from '../functions/api/auth';

function createMockD1(): any {
  const db = new DatabaseSync(':memory:');
  return {
    prepare(query: string) {
      let boundValues: any[] = [];
      const trimmedUpper = query.trim().toUpperCase();
      const isReadQuery = trimmedUpper.startsWith('SELECT') || trimmedUpper.startsWith('PRAGMA');
      const stmt = {
        _isReadQuery: isReadQuery,
        bind(...values: any[]) {
          if (values.length > 100) {
            throw new Error(`D1_ERROR: too many SQL variables (${values.length})`);
          }
          boundValues = values;
          return stmt;
        },
        async first(colName?: string) {
          const row: any = db.prepare(query).get(...boundValues);
          if (!row) return null;
          if (colName) return row[colName] ?? null;
          return row;
        },
        async all() {
          const results = db.prepare(query).all(...boundValues);
          return { results, success: true, meta: { changes: 0 } };
        },
        async run() {
          const info = db.prepare(query).run(...boundValues);
          return {
            success: true,
            results: [],
            meta: {
              changes: Number(info.changes || 0),
              last_row_id: Number(info.lastInsertRowid || 0),
            },
          };
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      const results = [];
      for (const s of statements) {
        results.push(s._isReadQuery ? await s.all() : await s.run());
      }
      return results;
    },
  };
}

async function callRoute(d1: any, path: string, method = 'GET', token?: string, body?: any): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const request = new Request(`https://example.pages.dev${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return onRequest({
    request,
    env: { DB: d1 },
    params: {},
    waitUntil: () => {},
    next: () => Promise.resolve(new Response()),
    data: {},
  } as any);
}

async function runApiRoutesTest() {
  console.log('\n--- 6. 测试 Workers 路由集成 (/bootstrap, SSE sync-stream, 懒加载详情, 批量已读删除 & Graph $batch) ---');

  resetDbInitStateForTest();
  const d1 = createMockD1();

  // 初始化用户 + 2 个邮箱 + 3 封邮件
  const userId = 'usr_edge_test';
  const token = await createJwtToken({ id: userId, username: 'edgeadmin', role: 'admin' });

  // 触发建表并插入用户
  await callRoute(d1, '/api/auth/status');
  await d1.prepare(`
    INSERT INTO users (id, username, password_hash, role, status, created_at)
    VALUES (?, ?, ?, 'admin', 'active', ?)
  `).bind(userId, 'edgeadmin', '$pbkdf2$100000$00$00', Date.now()).run();

  const accA = `${userId}_alpha@outlook.com`;
  const accB = `${userId}_beta@outlook.com`;
  await saveAccount(d1, {
    id: accA,
    user_id: userId,
    email: 'alpha@outlook.com',
    refresh_token: 'rt_alpha_v1',
    status: 'active',
    last_email_received_at: '2026-12-01T00:00:00Z',
    unread_count: 2,
    created_at: Date.now(),
  });
  await saveAccount(d1, {
    id: accB,
    user_id: userId,
    email: 'beta@outlook.com',
    refresh_token: 'rt_beta_v1',
    status: 'active',
    unread_count: 1,
    created_at: Date.now(),
  });

  await saveEmails(d1, [
    {
      id: 'm_a1',
      user_id: userId,
      account_email: 'alpha@outlook.com',
      subject: 'Alpha OTP 123456',
      sender_name: 'ServiceA',
      sender_address: 'no-reply@a.com',
      received_at: '2026-12-01T01:00:00Z',
      body_preview: 'OTP: 123456',
      body_html: '<div><b>123456</b></div>',
      extracted_code: '123456',
      is_junk: 0,
      is_read: 0,
      raw_headers: JSON.stringify([{ name: 'X-Test', value: 'yes' }]),
    },
    {
      id: 'm_a2',
      user_id: userId,
      account_email: 'alpha@outlook.com',
      subject: 'Alpha Promo',
      sender_name: 'Promo',
      sender_address: 'promo@a.com',
      received_at: '2026-12-01T02:00:00Z',
      body_preview: 'Sale!',
      body_html: '<p>Sale</p>',
      is_junk: 1,
      is_read: 0,
    },
    {
      id: 'm_b1',
      user_id: userId,
      account_email: 'beta@outlook.com',
      subject: 'Beta Welcome',
      sender_name: 'ServiceB',
      sender_address: 'hi@b.com',
      received_at: '2026-12-01T03:00:00Z',
      body_preview: 'Welcome!',
      body_html: '<p>Welcome Beta</p>',
      is_junk: 0,
      is_read: 0,
    },
  ]);

  // 1. 测试 GET /api/bootstrap（轻量元数据 + 单次聚合返回）
  const bootResp = await callRoute(d1, '/api/bootstrap', 'GET', token);
  assert.strictEqual(bootResp.status, 200);
  const bootJson: any = await bootResp.json();
  assert.strictEqual(bootJson.success, true);
  assert.strictEqual(bootJson.user.username, 'edgeadmin');
  assert.strictEqual(bootJson.accounts.length, 2);
  assert.strictEqual(bootJson.emails.length, 3);
  assert.strictEqual(bootJson.emails[0].body_html, undefined, 'Bootstrap must strip body_html');
  assert.strictEqual(bootJson.emails[0].has_body, 1);
  console.log('✔ [PASS] GET /api/bootstrap returns user + accounts + metadata-only emails in 1 request.');

  // 2. 测试 GET /api/emails/:id 按需正文懒加载
  const detailResp = await callRoute(d1, '/api/emails/m_a1', 'GET', token);
  assert.strictEqual(detailResp.status, 200);
  const detailJson: any = await detailResp.json();
  assert.strictEqual(detailJson.email.body_html, '<div><b>123456</b></div>');
  assert(detailJson.email.raw_headers.includes('X-Test'));
  console.log('✔ [PASS] GET /api/emails/:id lazy loads body_html and raw_headers.');

  // 3. 拦截全局 fetch，验证 SSE /api/accounts/sync-stream + Graph $batch 增量拉取与远端批量操作
  const originalFetch = globalThis.fetch;
  let graphBatchCalls = 0;
  let patchSelectVerified = false;

  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const urlStr = String(input);
    if (urlStr === 'https://graph.microsoft.com/v1.0/$batch') {
      graphBatchCalls++;
      const auth = new Headers(init?.headers).get('Authorization') || '';
      const payload = JSON.parse(String(init?.body || '{}'));
      const reqs: any[] = payload.requests || [];

      if (auth.includes('MOCK_DEAD_VALID_TOKEN')) {
        return new Response(JSON.stringify({
          responses: reqs.map(r => ({ id: r.id, status: 200, body: { value: [] } })),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      // 模拟 beta 账号返回 403（无 Mail.ReadWrite 权限），alpha 返回 200/204
      if (auth.includes('MOCK_BETA_RO_TOKEN')) {
        return new Response(JSON.stringify({
          responses: reqs.map(r => ({ id: r.id, status: 403, body: { error: { code: 'ErrorAccessDenied' } } })),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      // 判断是拉邮件还是 PATCH/DELETE
      const responses = reqs.map(r => {
        if (r.method === 'GET' && r.id === 'inbox') {
          return {
            id: r.id,
            status: 200,
            body: {
              value: [
                {
                  id: 'm_a_new_1',
                  subject: 'New Login Code 998877',
                  receivedDateTime: '2026-12-01T04:00:00Z',
                  from: { emailAddress: { name: 'GitHub', address: 'noreply@github.com' } },
                  bodyPreview: 'Your verification code is 998877',
                  body: { contentType: 'html', content: '<p>998877</p>' },
                  isRead: false,
                },
              ],
            },
          };
        }
        if (r.method === 'GET' && r.id === 'junk') {
          return { id: r.id, status: 200, body: { value: [] } };
        }
        if (r.method === 'PATCH') {
          if (String(r.url).includes('$select=id,isRead')) {
            patchSelectVerified = true;
          }
          return { id: r.id, status: 200, body: { id: r.id, isRead: r.body?.isRead } };
        }
        if (r.method === 'DELETE') {
          return { id: r.id, status: 204 };
        }
        return { id: r.id, status: 200, body: {} };
      });

      return new Response(JSON.stringify({ responses }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected external fetch in unit test: ${urlStr}`);
  }) as any;

  try {
    // 3.1 SSE 流式批量同步（透传缓存 AT -> 0 次 OAuth Refresh，仅 1 次 Graph $batch）
    const sseResp = await callRoute(d1, '/api/accounts/sync-stream', 'POST', token, {
      account_ids: [accA],
      access_tokens: { [accA]: 'MOCK_ALPHA_VALID_ACCESS_TOKEN_1234567890' },
    });
    assert.strictEqual(sseResp.status, 200);
    assert(sseResp.headers.get('Content-Type')?.includes('text/event-stream'));

    const sseText = await sseResp.text();
    assert(sseText.includes('event: account'), 'SSE stream must emit account event');
    assert(sseText.includes('998877'), 'SSE account event must include extracted code 998877');
    assert(sseText.includes('event: done'), 'SSE stream must emit done event');
    assert.strictEqual(graphBatchCalls, 1, 'Syncing inbox+junk with cached AT must use exactly 1 Graph $batch subrequest');
    console.log('✔ [PASS] POST /api/accounts/sync-stream streams account + done events using 1 Graph $batch call.');

    // 3.1.1 空箱同步（0 封邮件且无报错）必须标记为 active（正常），而非 empty
    const emptyAccId = `${userId}_empty@outlook.com`;
    await saveAccount(d1, {
      id: emptyAccId,
      user_id: userId,
      email: 'empty@outlook.com',
      refresh_token: 'rt_empty_v1',
      status: 'idle',
      created_at: Date.now(),
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      if (String(input) === 'https://graph.microsoft.com/v1.0/$batch') {
        const auth = new Headers(init?.headers).get('Authorization') || '';
        if (auth.includes('MOCK_EMPTY_VALID_TOKEN')) {
          const payload = JSON.parse(String(init?.body || '{}'));
          return new Response(JSON.stringify({
            responses: (payload.requests || []).map((r: any) => ({ id: r.id, status: 200, body: { value: [] } })),
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return prevFetch(input, init);
    }) as any;

    const emptySseResp = await callRoute(d1, '/api/accounts/sync-stream', 'POST', token, {
      account_ids: [emptyAccId],
      access_tokens: { [emptyAccId]: 'MOCK_EMPTY_VALID_TOKEN_1234567890' },
    });
    assert.strictEqual(emptySseResp.status, 200);
    const emptySseText = await emptySseResp.text();
    assert(emptySseText.includes('"status":"active"'), 'Empty mailbox without error must be marked status=active');
    console.log('✔ [PASS] Empty healthy mailbox is marked status=active (normal).');
    globalThis.fetch = prevFetch;

    // 3.1.2 手动批量测试可明确包含已失效账号
    const deadAccId = `${userId}_manual_dead@outlook.com`;
    await saveAccount(d1, {
      id: deadAccId,
      user_id: userId,
      email: 'manual_dead@outlook.com',
      refresh_token: 'rt_manual_dead',
      status: 'dead',
      created_at: Date.now(),
    });
    const retryDeadResp = await callRoute(d1, '/api/accounts/sync-stream', 'POST', token, {
      account_ids: [deadAccId],
      retry_dead_ids: [deadAccId],
      access_tokens: { [deadAccId]: 'MOCK_DEAD_VALID_TOKEN_1234567890' },
    });
    assert.strictEqual(retryDeadResp.status, 200);
    const retryDeadText = await retryDeadResp.text();
    assert(retryDeadText.includes('"email":"manual_dead@outlook.com"'));
    assert(retryDeadText.includes('"status":"active"'));
    console.log('✔ [PASS] Explicit manual sync can test a previously dead account.');

    // 3.2 一键已读（跨 alpha 成功 + beta 403 权限不足优雅降级）
    const batchReadResp = await callRoute(d1, '/api/emails/batch-read', 'POST', token, {
      filter: { folder: 'inbox' },
      is_read: true,
      sync_remote: true,
      access_tokens: {
        [accA]: 'MOCK_ALPHA_VALID_ACCESS_TOKEN_1234567890',
        [accB]: 'MOCK_BETA_RO_TOKEN_1234567890',
      },
    });
    assert.strictEqual(batchReadResp.status, 200);
    const brJson: any = await batchReadResp.json();
    assert.strictEqual(brJson.success, true);
    assert.strictEqual(brJson.affected_count, 3, 'Should mark m_a1, m_a_new_1, m_b1 read (excluding junk m_a2)');
    assert.strictEqual(patchSelectVerified, true, 'Graph PATCH must include ?$select=id,isRead to protect 10ms CPU');
    assert.strictEqual(brJson.remote_sync.succeeded, 2, 'Alpha 2 inbox emails synced to remote');
    assert.strictEqual(brJson.remote_sync.failed, 1, 'Beta 1 email failed due to 403');
    assert.deepStrictEqual(brJson.remote_sync.permission_denied_accounts, ['beta@outlook.com']);
    console.log('✔ [PASS] POST /api/emails/batch-read Graph $batch PATCH?$select=id,isRead & 403 graceful degradation verified.');

    // 3.3 批量删除 + 远端 Graph $batch DELETE + 水位线推进防复活
    const batchDelResp = await callRoute(d1, '/api/emails/batch-delete', 'POST', token, {
      ids: ['m_a1', 'm_a2'],
      sync_remote: true,
      access_tokens: {
        [accA]: 'MOCK_ALPHA_VALID_ACCESS_TOKEN_1234567890',
      },
    });
    assert.strictEqual(batchDelResp.status, 200);
    const bdJson: any = await batchDelResp.json();
    assert.strictEqual(bdJson.success, true);
    assert.strictEqual(bdJson.affected_count, 2);
    assert.strictEqual(bdJson.remote_sync.succeeded, 2);
    console.log('✔ [PASS] POST /api/emails/batch-delete Graph $batch DELETE & D1 batch delete verified.');

    // 3.4 批量删除账号时清理账号邮件并限制在当前用户范围内
    const deleteAccA = `${userId}_delete_a@outlook.com`;
    const deleteAccB = `${userId}_delete_b@outlook.com`;
    const foreignAcc = 'another_user_delete@outlook.com';
    await d1.prepare(`
      INSERT INTO users (id, username, password_hash, role, status, created_at)
      VALUES (?, ?, ?, 'user', 'active', ?)
    `).bind('usr_other_user', 'otheruser', '$pbkdf2$100000$00$00', Date.now()).run();
    await saveAccount(d1, {
      id: deleteAccA,
      user_id: userId,
      email: 'delete_a@outlook.com',
      refresh_token: 'rt_delete_a',
      status: 'idle',
      created_at: Date.now(),
    });
    await saveAccount(d1, {
      id: deleteAccB,
      user_id: userId,
      email: 'delete_b@outlook.com',
      refresh_token: 'rt_delete_b',
      status: 'idle',
      created_at: Date.now(),
    });
    await saveAccount(d1, {
      id: foreignAcc,
      user_id: 'usr_other_user',
      email: 'delete_foreign@outlook.com',
      refresh_token: 'rt_delete_foreign',
      status: 'idle',
      created_at: Date.now(),
    });
    await saveEmails(d1, [
      {
        id: 'delete_mail_a',
        user_id: userId,
        account_email: 'delete_a@outlook.com',
        subject: 'Delete A',
        sender_name: 'Test',
        sender_address: 'test@example.com',
        received_at: '2026-12-01T04:00:00Z',
        body_preview: '',
        is_junk: 0,
        is_read: 0,
      },
      {
        id: 'delete_mail_b',
        user_id: userId,
        account_email: 'delete_b@outlook.com',
        subject: 'Delete B',
        sender_name: 'Test',
        sender_address: 'test@example.com',
        received_at: '2026-12-01T04:00:00Z',
        body_preview: '',
        is_junk: 0,
        is_read: 0,
      },
      {
        id: 'delete_mail_foreign',
        user_id: 'usr_other_user',
        account_email: 'delete_foreign@outlook.com',
        subject: 'Keep foreign',
        sender_name: 'Test',
        sender_address: 'test@example.com',
        received_at: '2026-12-01T04:00:00Z',
        body_preview: '',
        is_junk: 0,
        is_read: 0,
      },
    ]);

    const accountDeleteResp = await callRoute(d1, '/api/accounts/batch-delete', 'POST', token, {
      account_ids: [deleteAccA, deleteAccB, foreignAcc],
    });
    assert.strictEqual(accountDeleteResp.status, 200);
    const accountDeleteJson: any = await accountDeleteResp.json();
    assert.strictEqual(accountDeleteJson.deleted_count, 2);
    assert.strictEqual(
      (await d1.prepare('SELECT COUNT(*) AS count FROM emails WHERE user_id = ? AND account_email IN (?, ?)')
        .bind(userId, 'delete_a@outlook.com', 'delete_b@outlook.com').first()).count,
      0
    );
    assert.strictEqual(
      (await d1.prepare('SELECT COUNT(*) AS count FROM accounts WHERE id = ? AND user_id = ?')
        .bind(foreignAcc, 'usr_other_user').first()).count,
      1
    );
    assert.strictEqual(
      (await d1.prepare('SELECT COUNT(*) AS count FROM emails WHERE id = ?')
        .bind('delete_mail_foreign').first()).count,
      1
    );
    console.log('✔ [PASS] POST /api/accounts/batch-delete removes selected accounts and emails without crossing user boundaries.');

    const emptyDeleteResp = await callRoute(d1, '/api/accounts/batch-delete', 'POST', token, { account_ids: [] });
    assert.strictEqual(emptyDeleteResp.status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runApiRoutesTest().catch(err => {
  console.error('API routes test failed:', err);
  process.exit(1);
});
