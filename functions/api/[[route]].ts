/**
 * Cloudflare Pages Function: 全栈后端边缘网关
 * 路由：/api/* (同源免 CORS，支持用户注册/认证/管理、防穷举验证码、SSE 流式批量同步、D1 批处理与远端 Graph $batch)
 */

import type {
  RefreshTokenRequest,
  MailListRequest,
  MailListResponse,
  SyncStreamRequest,
  BatchEmailReadRequest,
  BatchEmailDeleteRequest
} from '../../src/types/api';

import {
  generateRandomCode,
  createCaptchaToken,
  verifyCaptcha,
  renderCaptchaSvg
} from './captcha';

import {
  hashPassword,
  verifyPassword,
  createJwtToken,
  getUserFromRequest
} from './auth';

import {
  getBootstrapData,
  getUserCount,
  findUserByUsername,
  findUserById,
  createUser,
  listAllUsers,
  updateUser,
  deleteUserAndData,
  listAccountsByUser,
  getAccountById,
  getAccountsByIds,
  saveAccountsBatch,
  updateAccountTags,
  commitSyncBatch,
  deleteAccount,
  deleteAccounts,
  purgeDeadAccounts,
  listEmailsByUser,
  getEmailById,
  updateEmailReadStatus,
  deleteEmail,
  queryEmailsForBatchAction,
  batchUpdateEmailsRead,
  batchDeleteEmails,
  type DbAccount,
  type DbEmail,
  type AccountSyncPatch
} from './db';

import {
  doRefreshToken,
  fetchMailMessages,
  syncSingleAccount,
  syncRemoteEmailsAction
} from './graph';

export { doRefreshToken, fetchMailMessages };

// 免费版 Workers 单次 SSE 请求安全软预算（硬上限：50 subrequests, 10ms CPU, 6 concurrent connections）
const SSE_MAX_SUBREQUESTS = 40;
const SSE_MAX_NEW_EMAILS = 30;
const SSE_MAX_RESPONSE_BYTES = 1_500_000;
const SSE_CONCURRENCY = 5;
const SSE_DB_FLUSH_EVERY = 5;

type RouteEnv = { OUTLOOK_CLIENT_ID?: string };

export const onRequest: PagesFunction<RouteEnv> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  // 跨域预检处理
  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      }
    });
  }

  try {
    const db = (env as any).DB as D1Database | undefined;

    // ==========================================
    // 0. 启动聚合接口 (/api/bootstrap): 1 次请求替代 /auth/me + /accounts + /emails
    // ==========================================
    if (path === "/api/bootstrap" && request.method === "GET") {
      if (!db) return errRes("数据库未配置", 500);
      const currentUser = await getUserFromRequest(request);
      if (!currentUser) return errRes("未登录或登录已过期", 401);

      const emailLimitParam = parseInt(url.searchParams.get("email_limit") || "200", 10);
      const emailLimit = Math.min(Math.max(1, isNaN(emailLimitParam) ? 200 : emailLimitParam), 1000);

      const data = await getBootstrapData(db, currentUser.sub, emailLimit);
      if (!data.user) return errRes("用户不存在", 401);
      if (data.user.status === 'disabled') return errRes("账号已被停用", 403);

      return jsonRes({
        success: true,
        user: data.user,
        accounts: data.accounts,
        emails: data.emails,
        server_time: Date.now(),
      });
    }

    // ==========================================
    // 1. 防穷举验证码路由
    // ==========================================
    if (path === "/api/auth/captcha" && request.method === "GET") {
      const code = generateRandomCode(4);
      const captchaId = await createCaptchaToken(code);
      const svg = renderCaptchaSvg(code);
      return jsonRes({ success: true, captcha_id: captchaId, svg });
    }

    // ==========================================
    // 2. 系统初始化与管理员状态查询
    // ==========================================
    if (path === "/api/auth/status" && request.method === "GET") {
      if (!db) {
        return jsonRes({ success: true, has_admin: false, db_ready: false });
      }
      const count = await getUserCount(db);
      return jsonRes({ success: true, has_admin: count > 0, db_ready: true });
    }

    // ==========================================
    // 3. 用户注册 (首位用户自动为 admin，含验证码防穷举)
    // ==========================================
    if (path === "/api/auth/register" && request.method === "POST") {
      if (!db) return errRes("D1 数据库未绑定，请配置 DB 绑定", 500);

      const body: any = await request.json().catch(() => ({}));
      const { username, password, captcha_id, captcha_code } = body;

      if (!username || typeof username !== 'string' || username.trim().length < 3) {
        return errRes("用户名至少需要 3 个字符");
      }
      if (!password || typeof password !== 'string' || password.length < 6) {
        return errRes("密码长度至少需要 6 位");
      }

      const captchaCheck = await verifyCaptcha(captcha_id, captcha_code);
      if (!captchaCheck.valid) {
        return errRes(captchaCheck.reason || "验证码错误", 400);
      }

      const cleanUsername = username.trim().toLowerCase();
      const existing = await findUserByUsername(db, cleanUsername);
      if (existing) {
        return errRes("该用户名已被注册，请更换其他用户名");
      }

      const userCount = await getUserCount(db);
      const role = userCount === 0 ? 'admin' : 'user';
      const passwordHash = await hashPassword(password);
      const now = Date.now();
      const userId = 'usr_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

      const newUser = {
        id: userId,
        username: cleanUsername,
        password_hash: passwordHash,
        role: role as 'admin' | 'user',
        status: 'active' as const,
        created_at: now,
        last_login_at: now,
      };

      await createUser(db, newUser);
      const token = await createJwtToken(newUser);

      return jsonRes({
        success: true,
        token,
        user: {
          id: newUser.id,
          username: newUser.username,
          role: newUser.role,
          status: newUser.status,
        },
      });
    }

    // ==========================================
    // 4. 用户登录 (含验证码防穷举)
    // ==========================================
    if (path === "/api/auth/login" && request.method === "POST") {
      if (!db) return errRes("D1 数据库未绑定，请配置 DB 绑定", 500);

      const body: any = await request.json().catch(() => ({}));
      const { username, password, captcha_id, captcha_code } = body;

      if (!username || !password) {
        return errRes("请输入用户名和密码");
      }

      const captchaCheck = await verifyCaptcha(captcha_id, captcha_code);
      if (!captchaCheck.valid) {
        return errRes(captchaCheck.reason || "验证码错误", 400);
      }

      const cleanUsername = username.trim().toLowerCase();
      const user = await findUserByUsername(db, cleanUsername);
      if (!user) {
        return errRes("用户名或密码错误");
      }

      if (user.status === 'disabled') {
        return errRes("该账号已被管理员停用，请联系管理员", 403);
      }

      const isMatch = await verifyPassword(password, user.password_hash);
      if (!isMatch) {
        return errRes("用户名或密码错误");
      }

      const now = Date.now();
      await updateUser(db, user.id, { last_login_at: now });

      const token = await createJwtToken(user);
      return jsonRes({
        success: true,
        token,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          status: user.status,
        },
      });
    }

    // ==========================================
    // 5. 当前登录用户详情
    // ==========================================
    if (path === "/api/auth/me" && request.method === "GET") {
      if (!db) return errRes("数据库未配置", 500);
      const currentUser = await getUserFromRequest(request);
      if (!currentUser) return errRes("未登录或登录已过期", 401);

      const user = await findUserById(db, currentUser.sub);
      if (!user) return errRes("用户不存在", 401);
      if (user.status === 'disabled') return errRes("账号已被停用", 403);

      return jsonRes({
        success: true,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          status: user.status,
          created_at: user.created_at,
          last_login_at: user.last_login_at,
        },
      });
    }

    // ==========================================
    // 6. 修改当前用户密码
    // ==========================================
    if (path === "/api/auth/change-password" && request.method === "POST") {
      if (!db) return errRes("数据库未配置", 500);
      const currentUser = await getUserFromRequest(request);
      if (!currentUser) return errRes("未登录", 401);

      const body: any = await request.json().catch(() => ({}));
      const { old_password, new_password } = body;

      if (!old_password || !new_password || new_password.length < 6) {
        return errRes("新密码长度必须至少为 6 位");
      }

      const user = await findUserById(db, currentUser.sub);
      if (!user) return errRes("用户不存在", 401);

      const isMatch = await verifyPassword(old_password, user.password_hash);
      if (!isMatch) {
        return errRes("原密码输入错误");
      }

      const newHash = await hashPassword(new_password);
      await updateUser(db, user.id, { password_hash: newHash });
      return jsonRes({ success: true, message: "密码修改成功" });
    }

    // ==========================================
    // 7. 管理员专属模块 (仅限 role === 'admin')
    // ==========================================
    if (path.startsWith("/api/admin/")) {
      if (!db) return errRes("数据库未配置", 500);
      const currentUser = await getUserFromRequest(request);
      if (!currentUser || currentUser.role !== 'admin') {
        return errRes("无权访问：仅超级管理员可执行该操作", 403);
      }

      if (path === "/api/admin/users" && request.method === "GET") {
        const users = await listAllUsers(db);
        return jsonRes({ success: true, users });
      }

      const matchUpdate = path.match(/^\/api\/admin\/users\/([^\/]+)$/);
      if (matchUpdate && request.method === "PUT") {
        const targetUserId = matchUpdate[1];
        const body: any = await request.json().catch(() => ({}));

        if (targetUserId === currentUser.sub && (body.role === 'user' || body.status === 'disabled')) {
          return errRes("管理员不可禁用自身或撤销自己的管理员权限");
        }

        const updates: any = {};
        if (body.role === 'admin' || body.role === 'user') updates.role = body.role;
        if (body.status === 'active' || body.status === 'disabled') updates.status = body.status;

        await updateUser(db, targetUserId, updates);
        return jsonRes({ success: true });
      }

      const matchReset = path.match(/^\/api\/admin\/users\/([^\/]+)\/reset-password$/);
      if (matchReset && request.method === "POST") {
        const targetUserId = matchReset[1];
        const body: any = await request.json().catch(() => ({}));
        const { new_password } = body;
        if (!new_password || new_password.length < 6) {
          return errRes("重置密码长度至少需要 6 位");
        }
        const newHash = await hashPassword(new_password);
        await updateUser(db, targetUserId, { password_hash: newHash });
        return jsonRes({ success: true, message: "密码重置成功" });
      }

      if (matchUpdate && request.method === "DELETE") {
        const targetUserId = matchUpdate[1];
        if (targetUserId === currentUser.sub) {
          return errRes("管理员不可删除自身账号");
        }
        await deleteUserAndData(db, targetUserId);
        return jsonRes({ success: true });
      }
    }

    // ==========================================
    // 8. 邮箱凭据管理 (用户强隔离)
    // ==========================================
    if (path.startsWith("/api/accounts")) {
      if (!db) return errRes("数据库未配置", 500);
      const currentUser = await getUserFromRequest(request);
      if (!currentUser) return errRes("请先登录", 401);

      // 8.1 获取当前用户所有邮箱
      if (path === "/api/accounts" && request.method === "GET") {
        const limitParam = url.searchParams.get("limit");
        const offsetParam = url.searchParams.get("offset");
        const options = limitParam ? {
          limit: Math.max(1, parseInt(limitParam, 10) || 100),
          offset: Math.max(0, parseInt(offsetParam || "0", 10) || 0)
        } : undefined;

        const list = await listAccountsByUser(db, currentUser.sub, options);
        return jsonRes({ success: true, accounts: list });
      }

      // 8.2 批量分批导入凭据（返回已入库记录，省去前端导入后二次全量重拉）
      if (path === "/api/accounts/import" && request.method === "POST") {
        const body: any = await request.json().catch(() => ({}));
        const accountsToImport: Array<{ email: string; password?: string; refresh_token: string; client_id?: string; tags?: string[] }> = body.accounts || [];
        const configuredClientId = env.OUTLOOK_CLIENT_ID?.trim();
        if (accountsToImport.some(item => !item.client_id?.trim() && !configuredClientId)) {
          return jsonRes({
            success: false,
            error: "Configure Cloudflare OUTLOOK_CLIENT_ID with a Microsoft app registration that supports personal Microsoft accounts, or include client_id for each imported account.",
          }, 400);
        }

        const now = Date.now();
        const records: DbAccount[] = [];

        for (const item of accountsToImport) {
          if (!item.email || !item.refresh_token) continue;
          const cleanEmail = item.email.trim().toLowerCase();
          const accountId = `${currentUser.sub}_${cleanEmail}`;

          records.push({
            id: accountId,
            user_id: currentUser.sub,
            email: cleanEmail,
            password: item.password || undefined,
            refresh_token: item.refresh_token.trim(),
            client_id: item.client_id?.trim() || configuredClientId,
            status: 'idle',
            tags: JSON.stringify(item.tags || []),
            created_at: now,
          });
        }

        const savedCount = await saveAccountsBatch(db, records);
        return jsonRes({ success: true, count: savedCount, accounts: records });
      }

      // 8.2.5 SSE 流式批量同步 (/api/accounts/sync-stream)
      // 单次 Worker 请求批量同步最多 15 个账号，实时 SSE 推送进度，批末单次 db.batch 落盘
      if (path === "/api/accounts/sync-stream" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as SyncStreamRequest;
        const requestedIds = Array.isArray(body.account_ids) ? body.account_ids.filter(Boolean) : [];
        if (requestedIds.length === 0) {
          return errRes("缺少 account_ids 参数", 400);
        }

        const accessTokensMap = body.access_tokens || {};
        const forceFull = Boolean(body.force_full);
        const retryDeadIds = new Set(
          Array.isArray(body.retry_dead_ids)
            ? body.retry_dead_ids.filter((id: unknown): id is string => typeof id === 'string')
            : []
        );

        // 1 次 D1 批量读取整批账号
        const fetchedAccounts = await getAccountsByIds(db, currentUser.sub, requestedIds);
        const accountById = new Map<string, DbAccount>();
        for (const acc of fetchedAccounts) {
          accountById.set(acc.id, acc);
        }

        // 按请求顺序排列待同步账号
        const orderedAccounts: DbAccount[] = [];
        for (const id of requestedIds) {
          const acc = accountById.get(id);
          if (acc && (acc.status !== 'dead' || retryDeadIds.has(acc.id))) {
            orderedAccounts.push(acc);
          }
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            const sendEvent = (event: string, payload: any) => {
              try {
                controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
              } catch {
                // 流可能已被客户端取消
              }
            };

            let subrequestsUsed = 0;
            let newEmailsTotal = 0;
            let processedBytesTotal = 0;
            let syncedCount = 0;
            let skippedWrites = 0;
            let cursor = 0;
            let budgetReached = false;

            const pendingPatches: AccountSyncPatch[] = [];
            const pendingEmails: DbEmail[] = [];
            const remainingIds: string[] = [];

            const flushDbIfNeeded = async (force = false) => {
              if (!force && pendingPatches.length < SSE_DB_FLUSH_EVERY && pendingEmails.length < 25) {
                return false;
              }
              if (pendingPatches.length === 0 && pendingEmails.length === 0) {
                return false;
              }
              const patches = pendingPatches.splice(0, pendingPatches.length);
              const emails = pendingEmails.splice(0, pendingEmails.length);
              await commitSyncBatch(db, patches, emails);
              return true;
            };

            const workerLoop = async () => {
              while (true) {
                if (budgetReached || cursor >= orderedAccounts.length) return;
                if (
                  subrequestsUsed >= SSE_MAX_SUBREQUESTS ||
                  newEmailsTotal >= SSE_MAX_NEW_EMAILS ||
                  processedBytesTotal >= SSE_MAX_RESPONSE_BYTES
                ) {
                  budgetReached = true;
                  return;
                }

                const idx = cursor++;
                const acc = orderedAccounts[idx];

                try {
                  const res = await syncSingleAccount(acc, {
                    cachedAccessToken: accessTokensMap[acc.id] || accessTokensMap[acc.email],
                    forceFull,
                    maxRefreshAttempts: 6,
                  });

                  subrequestsUsed += res.subrequestsUsed;
                  newEmailsTotal += res.emailsToSave.length;
                  processedBytesTotal += res.responseBytes;
                  syncedCount++;

                  if (res.dbSkipped) {
                    skippedWrites++;
                  } else {
                    if (res.accountPatch) pendingPatches.push(res.accountPatch);
                    if (res.emailsToSave.length > 0) pendingEmails.push(...res.emailsToSave);
                  }

                  // 立即流式推送单账号结果（仅推轻量化邮件元数据）
                  sendEvent('account', {
                    account: res.updatedAccount,
                    emails: res.emailSummaries,
                    new_count: res.emailSummaries.length,
                    access_token: res.newAccessToken,
                    expires_in: res.expiresIn,
                    db_skipped: res.dbSkipped,
                    error: res.error,
                  });

                  // 周期性安全 flush，避免中途断流丢滚动 RT
                  await flushDbIfNeeded(false);
                } catch (err: any) {
                  sendEvent('account', {
                    account: acc,
                    emails: [],
                    new_count: 0,
                    error: err?.message || String(err),
                  });
                }
              }
            };

            const workerCount = Math.min(SSE_CONCURRENCY, Math.max(1, orderedAccounts.length));
            await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

            // 收集因软预算熔断尚未处理的账号 ID，交由前端无缝接力下一批
            for (let i = cursor; i < orderedAccounts.length; i++) {
              remainingIds.push(orderedAccounts[i].id);
            }

            let dbFlushed = false;
            try {
              dbFlushed = await flushDbIfNeeded(true);
            } catch (err: any) {
              sendEvent('error', { error: err?.message || String(err) });
            }

            sendEvent('done', {
              synced_count: syncedCount,
              remaining_ids: remainingIds,
              skipped_writes: skippedWrites,
              db_flushed: dbFlushed,
              subrequests_used: subrequestsUsed,
            });
            controller.close();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }

      // 8.2.1 修改指定账号的注释标签
      const matchTags = path.match(/^\/api\/accounts\/([^\/]+)\/tags$/);
      if (matchTags && (request.method === "PUT" || request.method === "PATCH")) {
        const accountId = decodeURIComponent(matchTags[1]);
        const body: any = await request.json().catch(() => ({}));
        const rawTags = Array.isArray(body.tags) ? body.tags : [];
        const cleanTags: string[] = Array.from(new Set(rawTags.map((t: any) => String(t).trim()).filter(Boolean)));
        await updateAccountTags(db, currentUser.sub, accountId, cleanTags);
        return jsonRes({ success: true, tags: cleanTags });
      }

      // 8.3 同步单个账号（兼容旧路径，升级为增量拉取 + 单次 db.batch + 直接返回轻量新邮件与 AT）
      const matchSync = path.match(/^\/api\/accounts\/([^\/]+)\/sync$/);
      if (matchSync && request.method === "POST") {
        const accountId = decodeURIComponent(matchSync[1]);
        const account = await getAccountById(db, currentUser.sub, accountId);
        if (!account) return errRes("未找到该邮箱账号", 404);

        const body: any = await request.json().catch(() => ({}));
        const res = await syncSingleAccount(account, {
          cachedAccessToken: body?.access_token,
          forceFull: Boolean(body?.force_full),
          maxRefreshAttempts: 6,
        });

        await commitSyncBatch(
          db,
          res.accountPatch ? [res.accountPatch] : [],
          res.emailsToSave
        );

        const refreshedAcc = res.emailsToSave.length > 0
          ? (await getAccountById(db, currentUser.sub, accountId)) || res.updatedAccount
          : res.updatedAccount;

        return jsonRes({
          success: true,
          account: refreshedAcc,
          emails: res.emailSummaries,
          messages_count: res.emailSummaries.length,
          new_refresh_token: refreshedAcc.refresh_token,
          access_token: res.newAccessToken,
          expires_in: res.expiresIn,
        });
      }

      // 8.4 清理死号（同时清理关联邮件）
      if (path === "/api/accounts/purge-dead" && request.method === "POST") {
        const count = await purgeDeadAccounts(db, currentUser.sub);
        return jsonRes({ success: true, count });
      }

      // 8.5 批量删除账号及其关联邮件（仅当前用户）
      if (path === "/api/accounts/batch-delete" && request.method === "POST") {
        const body: any = await request.json().catch(() => ({}));
        const accountIds: string[] = Array.isArray(body.account_ids)
          ? Array.from(new Set<string>(body.account_ids.filter((id: unknown): id is string => typeof id === 'string').map((id: string) => id.trim()).filter(Boolean)))
          : [];
        if (accountIds.length === 0) return errRes("缺少 account_ids 参数", 400);

        const count = await deleteAccounts(db, currentUser.sub, accountIds);
        return jsonRes({ success: true, deleted_count: count });
      }

      // 8.6 删除单账号
      const matchDelete = path.match(/^\/api\/accounts\/([^\/]+)$/);
      if (matchDelete && request.method === "DELETE") {
        const accountId = decodeURIComponent(matchDelete[1]);
        await deleteAccount(db, currentUser.sub, accountId);
        return jsonRes({ success: true });
      }
    }

    // ==========================================
    // 9. 邮件列表、正文懒加载与一键/批量已读删除 (用户强隔离)
    // ==========================================
    if (path.startsWith("/api/emails")) {
      if (!db) return errRes("数据库未配置", 500);
      const currentUser = await getUserFromRequest(request);
      if (!currentUser) return errRes("请先登录", 401);

      // 9.1 查询邮件列表（默认轻量元数据，?include_body=true 兼容全量正文）
      if (path === "/api/emails" && request.method === "GET") {
        const accountEmail = url.searchParams.get("account_email") || undefined;
        const isJunkParam = url.searchParams.get("is_junk");
        const hasCodeParam = url.searchParams.get("has_code");
        const unreadOnlyParam = url.searchParams.get("unread_only");
        const includeBodyParam = url.searchParams.get("include_body");
        const search = url.searchParams.get("search") || undefined;
        const limitParam = parseInt(url.searchParams.get("limit") || "200", 10);
        const offsetParam = parseInt(url.searchParams.get("offset") || "0", 10);

        const limit = Math.min(Math.max(1, isNaN(limitParam) ? 200 : limitParam), 1000);
        const offset = Math.max(0, isNaN(offsetParam) ? 0 : offsetParam);

        const emails = await listEmailsByUser(db, currentUser.sub, {
          accountEmail,
          isJunk: isJunkParam !== null ? isJunkParam === 'true' : undefined,
          hasCode: hasCodeParam === 'true',
          unreadOnly: unreadOnlyParam === 'true',
          search,
          limit,
          offset,
          includeBody: includeBodyParam === 'true' || includeBodyParam === '1',
        });

        return jsonRes({ success: true, emails });
      }

      // 9.2 批量 / 一键标记已读或未读（同步 D1 + 微软 Outlook Graph $batch）
      if (path === "/api/emails/batch-read" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as BatchEmailReadRequest & {
          pending_items?: Array<{ id: string; account_email: string }>;
        };
        const isRead = Boolean(body.is_read);
        const syncRemote = body.sync_remote !== false;

        // 远端续传模式（D1 已在首批更新完毕，仅继续执行剩余远端 Graph $batch）
        if (body.remote_only && Array.isArray(body.pending_items) && body.pending_items.length > 0) {
          const remoteSync = await syncRemoteEmailsAction(
            db,
            currentUser.sub,
            body.pending_items,
            { type: 'read', isRead },
            { accessTokens: body.access_tokens, subrequestBudget: 35 }
          );
          return jsonRes({
            success: true,
            affected_count: 0,
            affected_ids: [],
            updated_accounts: [],
            remote_sync: remoteSync,
          });
        }

        const targets = await queryEmailsForBatchAction(db, currentUser.sub, {
          ids: body.ids,
          filter: body.filter,
          onlyUnread: !body.ids?.length && isRead, // 一键已读时仅筛选未读邮件，避免冗余更新与 Graph 请求
        });

        if (targets.length === 0) {
          return jsonRes({
            success: true,
            affected_count: 0,
            affected_ids: [],
            updated_accounts: [],
            remote_sync: {
              attempted: 0,
              succeeded: 0,
              failed: 0,
              permission_denied_accounts: [],
              rate_limited_accounts: [],
              pending_ids: [],
              pending_items: [],
            },
          });
        }

        const dbRes = await batchUpdateEmailsRead(db, currentUser.sub, targets, isRead);
        const remoteSync = syncRemote
          ? await syncRemoteEmailsAction(
              db,
              currentUser.sub,
              targets.map(t => ({ id: t.id, account_email: t.account_email })),
              { type: 'read', isRead },
              { accessTokens: body.access_tokens, subrequestBudget: 35 }
            )
          : undefined;

        return jsonRes({
          success: true,
          affected_count: dbRes.affectedCount,
          affected_ids: targets.map(t => t.id),
          updated_accounts: dbRes.updatedAccounts,
          remote_sync: remoteSync,
        });
      }

      // 9.3 批量 / 一键删除邮件（推进水位线防复活 + D1 批删 + 微软 Outlook Graph $batch 删除）
      if (path === "/api/emails/batch-delete" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as BatchEmailDeleteRequest & {
          pending_items?: Array<{ id: string; account_email: string }>;
        };
        const syncRemote = body.sync_remote !== false;

        if (body.remote_only && Array.isArray(body.pending_items) && body.pending_items.length > 0) {
          const remoteSync = await syncRemoteEmailsAction(
            db,
            currentUser.sub,
            body.pending_items,
            { type: 'delete' },
            { accessTokens: body.access_tokens, subrequestBudget: 35 }
          );
          return jsonRes({
            success: true,
            affected_count: 0,
            affected_ids: [],
            updated_accounts: [],
            remote_sync: remoteSync,
          });
        }

        const targets = await queryEmailsForBatchAction(db, currentUser.sub, {
          ids: body.ids,
          filter: body.filter,
        });

        if (targets.length === 0) {
          return jsonRes({
            success: true,
            affected_count: 0,
            affected_ids: [],
            updated_accounts: [],
            remote_sync: {
              attempted: 0,
              succeeded: 0,
              failed: 0,
              permission_denied_accounts: [],
              rate_limited_accounts: [],
              pending_ids: [],
              pending_items: [],
            },
          });
        }

        const dbRes = await batchDeleteEmails(db, currentUser.sub, targets);
        const remoteSync = syncRemote
          ? await syncRemoteEmailsAction(
              db,
              currentUser.sub,
              targets.map(t => ({ id: t.id, account_email: t.account_email })),
              { type: 'delete' },
              { accessTokens: body.access_tokens, subrequestBudget: 35 }
            )
          : undefined;

        return jsonRes({
          success: true,
          affected_count: dbRes.affectedCount,
          affected_ids: targets.map(t => t.id),
          updated_accounts: dbRes.updatedAccounts,
          remote_sync: remoteSync,
        });
      }

      // 9.4 单封标记已读/未读（同步远端）
      const matchRead = path.match(/^\/api\/emails\/([^\/]+)\/read$/);
      if (matchRead && request.method === "POST") {
        const emailId = decodeURIComponent(matchRead[1]);
        const body: any = await request.json().catch(() => ({}));
        const isRead = Boolean(body.is_read);
        const target = await updateEmailReadStatus(db, currentUser.sub, emailId, isRead);
        let remoteSync = undefined;
        if (target && body.sync_remote !== false) {
          remoteSync = await syncRemoteEmailsAction(
            db,
            currentUser.sub,
            [{ id: target.id, account_email: target.account_email }],
            { type: 'read', isRead },
            { accessTokens: body.access_tokens, subrequestBudget: 10 }
          );
        }
        return jsonRes({ success: true, remote_sync: remoteSync });
      }

      // 9.5 单封邮件详情按需懒加载 (body_html + raw_headers)
      const matchEmailDetail = path.match(/^\/api\/emails\/([^\/]+)$/);
      if (matchEmailDetail && request.method === "GET") {
        const emailId = decodeURIComponent(matchEmailDetail[1]);
        const email = await getEmailById(db, currentUser.sub, emailId);
        if (!email) return errRes("未找到该邮件", 404);
        return jsonRes({ success: true, email });
      }

      // 9.6 删除单封邮件（同步远端 + 推进水位线）
      if (matchEmailDetail && request.method === "DELETE") {
        const emailId = decodeURIComponent(matchEmailDetail[1]);
        const body: any = await request.json().catch(() => ({}));
        const target = await deleteEmail(db, currentUser.sub, emailId);
        let remoteSync = undefined;
        if (target && body?.sync_remote !== false) {
          remoteSync = await syncRemoteEmailsAction(
            db,
            currentUser.sub,
            [{ id: target.id, account_email: target.account_email }],
            { type: 'delete' },
            { accessTokens: body?.access_tokens, subrequestBudget: 10 }
          );
        }
        return jsonRes({ success: true, remote_sync: remoteSync });
      }
    }

    // ==========================================
    // 10. 原生/向下兼容无状态路由: /api/token/refresh
    // ==========================================
    if (path === "/api/token/refresh" && request.method === "POST") {
      const body = (await request.json()) as RefreshTokenRequest;
      if (!body.refresh_token) {
        return jsonRes({ success: false, error: "Missing refresh_token" }, 400);
      }
      const res = await doRefreshToken(body.refresh_token, body.client_id || env.OUTLOOK_CLIENT_ID);
      return jsonRes(res, res.success ? 200 : 400);
    }

    // ==========================================
    // 11. 原生/向下兼容无状态路由: /api/mail/list
    // ==========================================
    if (path === "/api/mail/list" && request.method === "POST") {
      const body = (await request.json()) as MailListRequest;
      let accessToken = body.access_token;
      let newRefreshToken: string | undefined = undefined;
      let usedClientId = body.client_id;

      if (!accessToken && body.refresh_token) {
        const tokenRes = await doRefreshToken(body.refresh_token, body.client_id || env.OUTLOOK_CLIENT_ID);
        if (!tokenRes.success) {
          return jsonRes(tokenRes, 400);
        }
        accessToken = tokenRes.access_token;
        newRefreshToken = tokenRes.new_refresh_token;
        usedClientId = tokenRes.client_id;
      }

      if (!accessToken) {
        return jsonRes({ success: false, error: "Missing access_token" }, 400);
      }

      const { messages, error, status, retryAfter } = await fetchMailMessages(
        accessToken,
        body.top || 25,
        body.include_junk !== false,
        body.since
      );
      if (error) {
        return jsonRes({ success: false, error, retry_after: retryAfter, new_refresh_token: newRefreshToken }, status || 500);
      }

      const responsePayload: MailListResponse = {
        success: true,
        messages,
        new_refresh_token: newRefreshToken,
        client_id: usedClientId,
      };

      return jsonRes(responsePayload);
    }

    return jsonRes({ error: "Endpoint not found" }, 404);
  } catch (err: any) {
    return jsonRes({ success: false, error: err.message || String(err) }, 500);
  }
};

function jsonRes(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

function errRes(message: string, status = 400) {
  return jsonRes({ success: false, error: message }, status);
}
