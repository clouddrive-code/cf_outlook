/**
 * Microsoft OAuth2 & Graph API 边缘高能客户端
 * 核心优化：
 * 1. Isolate 级 Access Token 短期缓存 + 客户端透传 AT 复用（1 小时内 0 次 Refresh）
 * 2. Graph POST /$batch 合并 Inbox + Junk 拉取（单号外连 2 -> 1）
 * 3. 水位线增量过滤 ($filter=receivedDateTime gt ...) + isRead 字段拉取
 * 4. Graph POST /$batch 远端批量已读 (PATCH?$select=id,isRead) 与批量删除 (DELETE)，20 封/批 + 预算熔断
 */

import type {
  RefreshTokenResponse,
  GraphMessageItem,
  EmailSummaryItem,
  RemoteSyncSummary
} from '../../src/types/api';
import { extractVerificationCode } from '../../src/services/codeParser';
import {
  getAccountsByEmails,
  updateAccountsRefreshTokensBatch,
  type DbAccount,
  type DbEmail,
  type AccountSyncPatch
} from './db';

// 优先 .default（继承原 RT 权限含读写），其次 Mail.ReadWrite，再回退 Mail.Read 兼容只读凭据
export const TOKEN_ENDPOINTS = [
  {
    url: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    scope: "https://graph.microsoft.com/.default offline_access"
  },
  {
    url: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
    scope: "https://graph.microsoft.com/.default offline_access"
  },
  {
    url: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scope: "https://graph.microsoft.com/.default offline_access"
  },
  {
    url: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    scope: "https://graph.microsoft.com/Mail.ReadWrite offline_access openid profile"
  },
  {
    url: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    scope: "https://graph.microsoft.com/Mail.Read offline_access openid profile"
  },
  {
    url: "https://login.live.com/oauth20_token.srf",
    scope: "https://graph.microsoft.com/.default offline_access"
  }
];

const DEAD_REGEX = /AADSTS50173|AADSTS700082|AADSTS700084/i;
const CLIENT_CONFIGURATION_REGEX = /invalid_client|AADSTS700016/i;

export function isDeadRefreshTokenError(error: string): boolean {
  return DEAD_REGEX.test(error);
}

// Worker Isolate 内存级短期 Access Token 缓存 (不写 D1，上限 500 条 LRU)
interface CachedAccessToken {
  accessToken: string;
  expiresAt: number;
  clientId?: string;
}

const isolateTokenCache = new Map<string, CachedAccessToken>();
const MAX_TOKEN_CACHE = 500;
const TOKEN_SAFETY_BUFFER_MS = 5 * 60 * 1000; // 提前 5 分钟失效

function getCachedToken(accountId: string): CachedAccessToken | null {
  const entry = isolateTokenCache.get(accountId);
  if (!entry) return null;
  if (Date.now() + TOKEN_SAFETY_BUFFER_MS >= entry.expiresAt) {
    isolateTokenCache.delete(accountId);
    return null;
  }
  return entry;
}

function setCachedToken(accountId: string, accessToken: string, expiresInSec = 3600, clientId?: string) {
  if (isolateTokenCache.size >= MAX_TOKEN_CACHE) {
    const oldestKey = isolateTokenCache.keys().next().value;
    if (oldestKey) isolateTokenCache.delete(oldestKey);
  }
  isolateTokenCache.set(accountId, {
    accessToken,
    expiresAt: Date.now() + Math.max(300, expiresInSec) * 1000,
    clientId,
  });
}

export function clearCachedToken(accountId: string) {
  isolateTokenCache.delete(accountId);
}

// Client ID 必须来自支持个人 Microsoft 账户的应用注册；不同应用 ID 不能互相代替。
export async function doRefreshToken(
  refreshToken: string,
  preferredClientId?: string,
  maxAttempts = TOKEN_ENDPOINTS.length
): Promise<RefreshTokenResponse & { attemptsUsed: number }> {
  const clientId = preferredClientId?.trim();
  if (!clientId) {
    return {
      success: false,
      error: "Missing Microsoft app Client ID. Configure Cloudflare OUTLOOK_CLIENT_ID with an app registration that supports personal Microsoft accounts, or provide client_id.",
      is_dead: false,
      attemptsUsed: 0,
    };
  }

  let lastError: string | null = null;
  let configurationError: string | null = null;
  let sawInvalidGrant = false;
  let attemptsUsed = 0;

  for (const ep of TOKEN_ENDPOINTS) {
    if (attemptsUsed >= maxAttempts) {
      return { success: false, error: lastError || "Refresh token attempt budget exceeded", is_dead: false, attemptsUsed };
    }
    attemptsUsed++;

    const form = new URLSearchParams();
    form.set("client_id", clientId);
    form.set("refresh_token", refreshToken);
    form.set("grant_type", "refresh_token");
    if (ep.scope) form.set("scope", ep.scope);

    try {
      const resp = await fetch(ep.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Accept": "application/json",
        },
        body: form.toString(),
      });

      const data: any = await resp.json().catch(() => ({}));

      if (resp.ok && data.access_token) {
        return {
          success: true,
          access_token: data.access_token,
          expires_in: Number(data.expires_in) || 3600,
          new_refresh_token: data.refresh_token || refreshToken,
          client_id: clientId,
          attemptsUsed,
        };
      }

      const errDesc = String(data.error_description || data.error || `HTTP ${resp.status}`);
      const errorDetails = `${data.error || ""} ${errDesc}`;
      lastError = errDesc;
      if (/invalid_grant/i.test(errorDetails)) sawInvalidGrant = true;

      // 应用不支持消费者账户或 Client ID 无效时，切换令牌端点无法修复应用注册配置。
      if (CLIENT_CONFIGURATION_REGEX.test(errorDetails)) {
        return {
          success: false,
          error: errDesc,
          is_dead: false,
          configuration_error: true,
          attemptsUsed,
        };
      }

      if (/AADSTS9002332/i.test(errorDetails)) {
        configurationError = errDesc;
      }

      if (isDeadRefreshTokenError(errorDetails)) {
        return {
          success: false,
          error: `${errDesc} Reauthorize this mailbox with an app registration that supports this account type.`,
          is_dead: true,
          requires_reauth: true,
          attemptsUsed,
        };
      }
    } catch (e: any) {
      lastError = e?.message || String(e);
    }
  }

  const error = configurationError || lastError || "Refresh token failed";
  const requiresReauth = sawInvalidGrant && !configurationError;
  return {
    success: false,
    error: requiresReauth
      ? `${error} Verify the Client ID matches this refresh token; if it is expired or revoked, reauthorize the mailbox.`
      : error,
    is_dead: false,
    configuration_error: Boolean(configurationError),
    requires_reauth: requiresReauth,
    attemptsUsed,
  };
}

export async function resolveAccountAccessToken(
  account: DbAccount,
  options?: { clientAccessToken?: string; maxRefreshAttempts?: number; skipCache?: boolean }
): Promise<{
  success: boolean;
  accessToken?: string;
  expiresIn?: number;
  newRefreshToken?: string;
  clientId?: string;
  isDead?: boolean;
  error?: string;
  subrequestsUsed: number;
  fromCache: boolean;
}> {
  if (!options?.skipCache) {
    if (options?.clientAccessToken && options.clientAccessToken.length > 20) {
      return {
        success: true,
        accessToken: options.clientAccessToken,
        clientId: account.client_id,
        subrequestsUsed: 0,
        fromCache: true,
      };
    }

    const cached = getCachedToken(account.id);
    if (cached) {
      return {
        success: true,
        accessToken: cached.accessToken,
        expiresIn: Math.max(60, Math.floor((cached.expiresAt - Date.now()) / 1000)),
        clientId: cached.clientId || account.client_id,
        subrequestsUsed: 0,
        fromCache: true,
      };
    }
  }

  const tokenRes = await doRefreshToken(
    account.refresh_token,
    account.client_id,
    options?.maxRefreshAttempts ?? TOKEN_ENDPOINTS.length
  );

  if (!tokenRes.success || !tokenRes.access_token) {
    return {
      success: false,
      isDead: tokenRes.is_dead,
      error: tokenRes.error,
      subrequestsUsed: tokenRes.attemptsUsed,
      fromCache: false,
    };
  }

  setCachedToken(account.id, tokenRes.access_token, tokenRes.expires_in || 3600, tokenRes.client_id);
  return {
    success: true,
    accessToken: tokenRes.access_token,
    expiresIn: tokenRes.expires_in || 3600,
    newRefreshToken: tokenRes.new_refresh_token,
    clientId: tokenRes.client_id || account.client_id,
    subrequestsUsed: tokenRes.attemptsUsed,
    fromCache: false,
  };
}

function formatGraphFilterUtc(isoStr: string): string | null {
  const ms = Date.parse(isoStr);
  if (isNaN(ms)) return null;
  // 回退 2 秒冗余，防止同秒到达的邮件漏拉（靠主键 INSERT OR IGNORE 幂等去重）
  const safeDate = new Date(Math.max(0, ms - 2000));
  return safeDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * 使用 Microsoft Graph POST /$batch 在单次外部 subrequest 中同时增量拉取收件箱与垃圾箱
 */
export async function fetchMailMessages(
  accessToken: string,
  top = 25,
  includeJunk = true,
  sinceIso?: string
): Promise<{
  messages: GraphMessageItem[];
  error?: string;
  status?: number;
  retryAfter?: number;
  subrequestsUsed: number;
  responseBytes: number;
}> {
  const safeTop = Math.min(50, Math.max(5, top));
  const selectFields = "id,subject,receivedDateTime,from,bodyPreview,body,isRead,toRecipients,ccRecipients,internetMessageHeaders";

  let query = `$top=${safeTop}&$orderby=receivedDateTime desc&$select=${selectFields}`;
  const filterUtc = sinceIso ? formatGraphFilterUtc(sinceIso) : null;
  if (filterUtc) {
    query = `$filter=${encodeURIComponent(`receivedDateTime gt ${filterUtc}`)}&${query}`;
  }

  // 单箱（不含垃圾箱）直接 GET，双箱用 /$batch 合并为 1 个 subrequest
  if (!includeJunk) {
    const resp = await fetch(`https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?${query}`, {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
      },
    });
    const retryAfter = Number(resp.headers.get("Retry-After") || 0) || undefined;
    const rawText = await resp.text();
    const responseBytes = rawText.length;
    const data: any = safeJsonParse(rawText);

    if (resp.status === 429) {
      return { messages: [], error: "Rate limited by Microsoft Graph (429)", status: 429, retryAfter: retryAfter || 30, subrequestsUsed: 1, responseBytes };
    }
    if (!resp.ok && resp.status !== 404) {
      return { messages: [], error: `Graph inbox HTTP ${resp.status}`, status: resp.status, subrequestsUsed: 1, responseBytes };
    }

    const items: GraphMessageItem[] = data?.value || [];
    return { messages: dedupeAndSortMessages(items), subrequestsUsed: 1, responseBytes };
  }

  const batchBody = {
    requests: [
      {
        id: "inbox",
        method: "GET",
        url: `/me/mailFolders/inbox/messages?${query}`,
      },
      {
        id: "junk",
        method: "GET",
        url: `/me/mailFolders/junkemail/messages?${query}`,
      },
    ],
  };

  const resp = await fetch("https://graph.microsoft.com/v1.0/$batch", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify(batchBody),
  });

  const outerRetryAfter = Number(resp.headers.get("Retry-After") || 0) || undefined;
  const rawText = await resp.text();
  const responseBytes = rawText.length;
  const data: any = safeJsonParse(rawText);

  if (resp.status === 429) {
    return { messages: [], error: "Rate limited by Microsoft Graph (429)", status: 429, retryAfter: outerRetryAfter || 30, subrequestsUsed: 1, responseBytes };
  }
  if (resp.status === 401) {
    return { messages: [], error: "Graph HTTP 401 Unauthorized", status: 401, subrequestsUsed: 1, responseBytes };
  }
  if (!resp.ok) {
    return { messages: [], error: `Graph $batch HTTP ${resp.status}`, status: resp.status, subrequestsUsed: 1, responseBytes };
  }

  const responses: any[] = Array.isArray(data?.responses) ? data.responses : [];
  const inboxRes = responses.find(r => r.id === "inbox");
  const junkRes = responses.find(r => r.id === "junk");

  if (inboxRes?.status === 429 || junkRes?.status === 429) {
    const retrySec = Number(
      inboxRes?.headers?.["Retry-After"] ||
      inboxRes?.headers?.["retry-after"] ||
      junkRes?.headers?.["Retry-After"] ||
      junkRes?.headers?.["retry-after"] ||
      outerRetryAfter ||
      30
    );
    return { messages: [], error: "Rate limited by Microsoft Graph (429)", status: 429, retryAfter: retrySec, subrequestsUsed: 1, responseBytes };
  }

  if (inboxRes?.status === 401 || junkRes?.status === 401) {
    return { messages: [], error: "Graph HTTP 401 Unauthorized", status: 401, subrequestsUsed: 1, responseBytes };
  }

  if (inboxRes && inboxRes.status >= 400 && inboxRes.status !== 404) {
    return { messages: [], error: `Graph inbox HTTP ${inboxRes.status}`, status: inboxRes.status, subrequestsUsed: 1, responseBytes };
  }

  const rawList: GraphMessageItem[] = [...(inboxRes?.body?.value || [])];
  if (Array.isArray(junkRes?.body?.value)) {
    for (const item of junkRes.body.value) {
      item.__is_junk = true;
      rawList.push(item);
    }
  }

  return {
    messages: dedupeAndSortMessages(rawList),
    subrequestsUsed: 1,
    responseBytes,
  };
}

function dedupeAndSortMessages(rawList: GraphMessageItem[]): GraphMessageItem[] {
  const seen = new Set<string>();
  const deduped: GraphMessageItem[] = [];
  for (const m of rawList) {
    if (!m.id || !seen.has(m.id)) {
      if (m.id) seen.add(m.id);
      deduped.push(m);
    }
  }
  deduped.sort((a, b) => new Date(b.receivedDateTime || 0).getTime() - new Date(a.receivedDateTime || 0).getTime());
  return deduped;
}

function safeJsonParse(raw: string): any {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export interface SingleAccountSyncOutput {
  updatedAccount: DbAccount;
  accountPatch: AccountSyncPatch | null; // null 表示完全无变化且未满节流间隔，跳过 D1 写入
  emailsToSave: DbEmail[];
  emailSummaries: EmailSummaryItem[];
  newAccessToken?: string;
  expiresIn?: number;
  subrequestsUsed: number;
  responseBytes: number;
  dbSkipped: boolean;
  error?: string;
}

const ACCOUNT_NOOP_WRITE_THROTTLE_MS = 15 * 60 * 1000; // 无变化时 15 分钟内跳过 D1 写

/**
 * 同步单个账号（增量拉取 + 单次验证码提取 + D1 脏检查写抑制）
 */
export async function syncSingleAccount(
  account: DbAccount,
  options?: {
    cachedAccessToken?: string;
    forceFull?: boolean;
    maxRefreshAttempts?: number;
  }
): Promise<SingleAccountSyncOutput> {
  const now = Date.now();
  let totalSubrequests = 0;
  let totalBytes = 0;

  let tokenInfo = await resolveAccountAccessToken(account, {
    clientAccessToken: options?.cachedAccessToken,
    maxRefreshAttempts: options?.maxRefreshAttempts ?? TOKEN_ENDPOINTS.length,
  });
  totalSubrequests += tokenInfo.subrequestsUsed;

  if (!tokenInfo.success || !tokenInfo.accessToken) {
    const newStatus = tokenInfo.isDead ? 'dead' : 'idle';
    const patch: AccountSyncPatch = {
      accountId: account.id,
      userId: account.user_id,
      email: account.email,
      status: newStatus,
      dead_reason: tokenInfo.error || 'Refresh token failed',
      rate_limit_until: null,
      last_checked_at: now,
    };
    return {
      updatedAccount: {
        ...account,
        status: newStatus,
        dead_reason: patch.dead_reason || undefined,
        rate_limit_until: undefined,
        last_checked_at: now,
      },
      accountPatch: patch,
      emailsToSave: [],
      emailSummaries: [],
      subrequestsUsed: totalSubrequests,
      responseBytes: 0,
      dbSkipped: false,
      error: tokenInfo.error,
    };
  }

  const sinceIso = options?.forceFull ? undefined : account.last_email_received_at;
  const topLimit = sinceIso ? 25 : 20;

  let mailRes = await fetchMailMessages(tokenInfo.accessToken, topLimit, true, sinceIso);
  totalSubrequests += mailRes.subrequestsUsed;
  totalBytes += mailRes.responseBytes;

  // 若透传/缓存的 Access Token 提前失效 (401)，立即清缓存并刷新 1 次重试
  if (mailRes.status === 401 && tokenInfo.fromCache) {
    clearCachedToken(account.id);
    tokenInfo = await resolveAccountAccessToken(account, {
      skipCache: true,
      maxRefreshAttempts: options?.maxRefreshAttempts ?? TOKEN_ENDPOINTS.length,
    });
    totalSubrequests += tokenInfo.subrequestsUsed;

    if (!tokenInfo.success || !tokenInfo.accessToken) {
      const newStatus = tokenInfo.isDead ? 'dead' : 'idle';
      const patch: AccountSyncPatch = {
        accountId: account.id,
        userId: account.user_id,
        email: account.email,
        status: newStatus,
        dead_reason: tokenInfo.error || 'Refresh token failed',
        rate_limit_until: null,
        last_checked_at: now,
      };
      return {
        updatedAccount: {
          ...account,
          status: newStatus,
          dead_reason: patch.dead_reason || undefined,
          last_checked_at: now,
        },
        accountPatch: patch,
        emailsToSave: [],
        emailSummaries: [],
        subrequestsUsed: totalSubrequests,
        responseBytes: totalBytes,
        dbSkipped: false,
        error: tokenInfo.error,
      };
    }

    mailRes = await fetchMailMessages(tokenInfo.accessToken, topLimit, true, sinceIso);
    totalSubrequests += mailRes.subrequestsUsed;
    totalBytes += mailRes.responseBytes;
  }

  const effectiveRT = tokenInfo.newRefreshToken || account.refresh_token;
  const rtChanged = Boolean(tokenInfo.newRefreshToken && tokenInfo.newRefreshToken !== account.refresh_token);
  const clientIdChanged = Boolean(tokenInfo.clientId && tokenInfo.clientId !== account.client_id);
  const effectiveClientId = tokenInfo.clientId || account.client_id;

  if (mailRes.error) {
    if (mailRes.status === 429) {
      const rateLimitUntil = now + (mailRes.retryAfter || 30) * 1000;
      const patch: AccountSyncPatch = {
        accountId: account.id,
        userId: account.user_id,
        email: account.email,
        refresh_token: rtChanged ? effectiveRT : undefined,
        client_id: clientIdChanged ? effectiveClientId : undefined,
        status: 'rate_limited',
        dead_reason: null,
        rate_limit_until: rateLimitUntil,
        last_checked_at: now,
      };
      return {
        updatedAccount: {
          ...account,
          refresh_token: effectiveRT,
          client_id: effectiveClientId,
          status: 'rate_limited',
          rate_limit_until: rateLimitUntil,
          last_checked_at: now,
        },
        accountPatch: patch,
        emailsToSave: [],
        emailSummaries: [],
        newAccessToken: tokenInfo.accessToken,
        expiresIn: tokenInfo.expiresIn,
        subrequestsUsed: totalSubrequests,
        responseBytes: totalBytes,
        dbSkipped: false,
        error: mailRes.error,
      };
    }

    const patch: AccountSyncPatch = {
      accountId: account.id,
      userId: account.user_id,
      email: account.email,
      refresh_token: rtChanged ? effectiveRT : undefined,
      client_id: clientIdChanged ? effectiveClientId : undefined,
      status: 'idle',
      dead_reason: mailRes.error,
      rate_limit_until: null,
      last_checked_at: now,
    };
    return {
      updatedAccount: {
        ...account,
        refresh_token: effectiveRT,
        client_id: effectiveClientId,
        status: 'idle',
        dead_reason: mailRes.error,
        last_checked_at: now,
      },
      accountPatch: patch,
      emailsToSave: [],
      emailSummaries: [],
      newAccessToken: tokenInfo.accessToken,
      expiresIn: tokenInfo.expiresIn,
      subrequestsUsed: totalSubrequests,
      responseBytes: totalBytes,
      dbSkipped: false,
      error: mailRes.error,
    };
  }

  const messages = mailRes.messages || [];
  let latestCode = account.latest_code;
  let latestCodeTime = account.latest_code_time;
  let maxReceivedAt = account.last_email_received_at;

  const emailsToSave: DbEmail[] = [];
  const emailSummaries: EmailSummaryItem[] = [];
  const lowerEmail = account.email.toLowerCase();

  // 单次遍历提取验证码与元数据（消除原代码重复调用 2 次 extractVerificationCode）
  for (const m of messages) {
    const subject = m.subject || '(无主题)';
    const bodyPreview = m.bodyPreview || '';
    const bodyHtml = m.body?.content || '';
    const receivedAt = m.receivedDateTime || new Date().toISOString();
    const extractedCode = extractVerificationCode(subject, bodyPreview, bodyHtml);

    if (extractedCode) {
      if (!latestCodeTime || new Date(receivedAt).getTime() >= new Date(latestCodeTime).getTime()) {
        latestCode = extractedCode;
        latestCodeTime = receivedAt;
      }
    }

    if (!maxReceivedAt || receivedAt > maxReceivedAt) {
      maxReceivedAt = receivedAt;
    }

    const isJunk = m.__is_junk ? 1 : 0;
    const isRead = m.isRead ? 1 : 0;

    emailsToSave.push({
      id: m.id,
      user_id: account.user_id,
      account_email: lowerEmail,
      subject,
      sender_name: m.from?.emailAddress?.name || '',
      sender_address: m.from?.emailAddress?.address || '',
      received_at: receivedAt,
      body_preview: bodyPreview,
      body_html: bodyHtml,
      extracted_code: extractedCode,
      is_junk: isJunk,
      is_read: isRead,
      raw_headers: m.internetMessageHeaders ? JSON.stringify(m.internetMessageHeaders) : undefined,
    });

    emailSummaries.push({
      id: m.id,
      user_id: account.user_id,
      account_email: lowerEmail,
      subject,
      sender_name: m.from?.emailAddress?.name || '',
      sender_address: m.from?.emailAddress?.address || '',
      received_at: receivedAt,
      body_preview: bodyPreview,
      has_body: bodyHtml.length > 0 ? 1 : 0,
      extracted_code: extractedCode,
      is_junk: isJunk,
      is_read: isRead,
    });
  }

  // 只要同步无报错（即使空箱 0 封邮件）统一视为正常 active
  const newStatus = 'active';

  const statusChanged = newStatus !== account.status || Boolean(account.dead_reason) || Boolean(account.rate_limit_until);
  const watermarkChanged = Boolean(maxReceivedAt && maxReceivedAt !== account.last_email_received_at);
  const codeChanged = latestCode !== account.latest_code || latestCodeTime !== account.latest_code_time;
  const throttleExpired = !account.last_checked_at || (now - account.last_checked_at >= ACCOUNT_NOOP_WRITE_THROTTLE_MS);

  const shouldWriteAccount = rtChanged || clientIdChanged || statusChanged || watermarkChanged || codeChanged || emailsToSave.length > 0 || throttleExpired;

  const accountPatch: AccountSyncPatch | null = shouldWriteAccount ? {
    accountId: account.id,
    userId: account.user_id,
    email: lowerEmail,
    refresh_token: rtChanged ? effectiveRT : undefined,
    client_id: clientIdChanged ? effectiveClientId : undefined,
    status: newStatus,
    dead_reason: null,
    rate_limit_until: null,
    last_checked_at: now,
    last_email_received_at: maxReceivedAt,
    recalculate_unread: emailsToSave.length > 0,
    latest_code: latestCode,
    latest_code_time: latestCodeTime,
  } : null;

  const updatedAccount: DbAccount = {
    ...account,
    refresh_token: effectiveRT,
    client_id: effectiveClientId,
    status: newStatus,
    dead_reason: undefined,
    rate_limit_until: undefined,
    last_checked_at: now,
    last_email_received_at: maxReceivedAt,
    latest_code: latestCode,
    latest_code_time: latestCodeTime,
  };

  return {
    updatedAccount,
    accountPatch,
    emailsToSave,
    emailSummaries,
    newAccessToken: tokenInfo.accessToken,
    expiresIn: tokenInfo.expiresIn,
    subrequestsUsed: totalSubrequests,
    responseBytes: totalBytes,
    dbSkipped: !shouldWriteAccount && emailsToSave.length === 0,
  };
}

/**
 * 远端 Outlook 批量已读 / 批量删除同步引擎 (Graph POST /$batch, 每批最多 20 封)
 * 带免费版 subrequest 软预算保护：超预算项自动返回 pending_ids 由前端续传
 */
export async function syncRemoteEmailsAction(
  db: D1Database,
  userId: string,
  targets: Array<{ id: string; account_email: string }>,
  action: { type: 'read'; isRead: boolean } | { type: 'delete' },
  options?: {
    accessTokens?: Record<string, string>;
    subrequestBudget?: number;
  }
): Promise<RemoteSyncSummary> {
  const summary: RemoteSyncSummary = {
    attempted: targets.length,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    permission_denied_accounts: [],
    rate_limited_accounts: [],
    pending_ids: [],
    pending_items: [],
    new_access_tokens: {},
  };

  if (targets.length === 0) return summary;

  const budget = options?.subrequestBudget ?? 35;
  let subrequestsUsed = 0;

  // 按 account_email 分组，每个账号内的邮件以 20 封/批合并成 1 个 Graph $batch
  const grouped = new Map<string, string[]>();
  for (const t of targets) {
    const key = t.account_email.toLowerCase();
    const list = grouped.get(key) || [];
    list.push(t.id);
    grouped.set(key, list);
  }

  const accountEmails = Array.from(grouped.keys());
  const accounts = await getAccountsByEmails(db, userId, accountEmails);
  const accountByEmail = new Map<string, DbAccount>();
  for (const acc of accounts) {
    accountByEmail.set(acc.email.toLowerCase(), acc);
  }

  const rolledTokens: Array<{ id: string; refresh_token: string; client_id?: string }> = [];
  const permDeniedSet = new Set<string>();
  const rateLimitedSet = new Set<string>();
  const GRAPH_BATCH_LIMIT = 20;

  for (const [accEmail, msgIds] of grouped.entries()) {
    const account = accountByEmail.get(accEmail);
    if (!account || account.status === 'dead') {
      summary.skipped = (summary.skipped || 0) + msgIds.length;
      continue;
    }

    const providedAT = options?.accessTokens?.[account.id] || options?.accessTokens?.[accEmail];
    const hasCachedOrProvided = Boolean(providedAT || getCachedToken(account.id));
    const minNeeded = hasCachedOrProvided ? 1 : 2;

    if (subrequestsUsed + minNeeded > budget) {
      for (const id of msgIds) {
        summary.pending_ids.push(id);
        summary.pending_items!.push({ id, account_email: accEmail });
      }
      continue;
    }

    let tokenInfo = await resolveAccountAccessToken(account, {
      clientAccessToken: providedAT,
      maxRefreshAttempts: Math.min(TOKEN_ENDPOINTS.length, Math.max(1, budget - subrequestsUsed - 1)),
    });
    subrequestsUsed += tokenInfo.subrequestsUsed;

    if (!tokenInfo.success || !tokenInfo.accessToken) {
      summary.failed += msgIds.length;
      continue;
    }

    if (tokenInfo.newRefreshToken && tokenInfo.newRefreshToken !== account.refresh_token) {
      rolledTokens.push({
        id: account.id,
        refresh_token: tokenInfo.newRefreshToken,
        client_id: tokenInfo.clientId,
      });
    }
    if (tokenInfo.accessToken && tokenInfo.expiresIn) {
      summary.new_access_tokens![account.id] = {
        access_token: tokenInfo.accessToken,
        expires_in: tokenInfo.expiresIn,
      };
    }

    let stopAccount = false;

    for (let i = 0; i < msgIds.length; i += GRAPH_BATCH_LIMIT) {
      const chunk = msgIds.slice(i, i + GRAPH_BATCH_LIMIT);

      if (stopAccount) {
        summary.failed += chunk.length;
        continue;
      }

      if (subrequestsUsed + 1 > budget) {
        for (let j = i; j < msgIds.length; j++) {
          summary.pending_ids.push(msgIds[j]);
          summary.pending_items!.push({ id: msgIds[j], account_email: accEmail });
        }
        break;
      }

      const sendBatch = async (token: string) => {
        subrequestsUsed++;
        const requests = chunk.map((msgId, idx) => {
          const encodedId = encodeURIComponent(msgId);
          if (action.type === 'read') {
            return {
              id: String(idx),
              method: 'PATCH',
              // 关键 CPU 优化：仅返回 id 与 isRead，防止微软回传 20 封完整正文 HTML 撑爆 10ms CPU
              url: `/me/messages/${encodedId}?$select=id,isRead`,
              headers: { 'Content-Type': 'application/json' },
              body: { isRead: action.isRead },
            };
          }
          return {
            id: String(idx),
            method: 'DELETE',
            url: `/me/messages/${encodedId}`,
          };
        });

        const resp = await fetch('https://graph.microsoft.com/v1.0/$batch', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify({ requests }),
        });
        const body: any = await resp.json().catch(() => ({}));
        return { status: resp.status, ok: resp.ok, body };
      };

      let activeAccessToken = tokenInfo.accessToken!;
      let batchRes = await sendBatch(activeAccessToken);

      // 若缓存 Token 401 失效，清缓存刷新一次并重发本批
      if (batchRes.status === 401 && tokenInfo.fromCache && subrequestsUsed + 2 <= budget) {
        clearCachedToken(account.id);
        tokenInfo = await resolveAccountAccessToken(account, {
          skipCache: true,
          maxRefreshAttempts: Math.min(TOKEN_ENDPOINTS.length, Math.max(1, budget - subrequestsUsed - 1)),
        });
        subrequestsUsed += tokenInfo.subrequestsUsed;
        if (tokenInfo.success && tokenInfo.accessToken) {
          activeAccessToken = tokenInfo.accessToken;
          if (tokenInfo.newRefreshToken && tokenInfo.newRefreshToken !== account.refresh_token) {
            rolledTokens.push({
              id: account.id,
              refresh_token: tokenInfo.newRefreshToken,
              client_id: tokenInfo.clientId,
            });
          }
          if (tokenInfo.expiresIn) {
            summary.new_access_tokens![account.id] = {
              access_token: activeAccessToken,
              expires_in: tokenInfo.expiresIn,
            };
          }
          batchRes = await sendBatch(activeAccessToken);
        }
      }

      if (batchRes.status === 429) {
        rateLimitedSet.add(accEmail);
        summary.failed += chunk.length;
        stopAccount = true;
        continue;
      }

      if (batchRes.status === 403) {
        permDeniedSet.add(accEmail);
        summary.failed += chunk.length;
        stopAccount = true;
        continue;
      }

      if (!batchRes.ok || !Array.isArray(batchRes.body?.responses)) {
        summary.failed += chunk.length;
        continue;
      }

      const respById = new Map<string, any>();
      for (const r of batchRes.body.responses) {
        respById.set(String(r.id), r);
      }

      for (let idx = 0; idx < chunk.length; idx++) {
        const sub = respById.get(String(idx));
        const st = Number(sub?.status || 500);
        if ((st >= 200 && st < 300) || st === 404) {
          summary.succeeded++;
        } else if (st === 403) {
          permDeniedSet.add(accEmail);
          summary.failed++;
          stopAccount = true;
        } else if (st === 429) {
          rateLimitedSet.add(accEmail);
          summary.failed++;
          stopAccount = true;
        } else {
          summary.failed++;
        }
      }
    }
  }

  // 将远端操作过程中顺带滚动刷新的 RT 原子写回 D1
  if (rolledTokens.length > 0) {
    await updateAccountsRefreshTokensBatch(db, rolledTokens).catch(() => {});
  }

  summary.permission_denied_accounts = Array.from(permDeniedSet);
  summary.rate_limited_accounts = Array.from(rateLimitedSet);
  return summary;
}
