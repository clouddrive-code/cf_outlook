import { db, type OutlookAccount, type StoredEmail } from '../db';
import type {
  MailListRequest,
  MailListResponse,
  SyncStreamAccountEvent,
  SyncStreamDoneEvent
} from '../types/api';
import { extractVerificationCode } from './codeParser';
import { getStoredToken, apiStreamPost } from './apiClient';

export interface SchedulerOptions {
  concurrency?: number;
  autoPoll?: boolean;
}

export interface SyncProgress {
  active: boolean;
  completed: number;
  total: number;
  pausedByVisibility: boolean;
}

interface CachedAccessToken {
  token: string;
  expiresAt: number;
}

const LEADER_KEY = 'cf_outlook_poll_leader_v1';
const LEADER_TTL_MS = 15000;
const TOKEN_BUFFER_MS = 5 * 60 * 1000;
const WARM_BATCH_SIZE = 15;   // 增量热账号每批 15 个（1 次 Worker SSE 请求）
const COLD_BATCH_SIZE = 6;    // 首次冷同步每批 6 个（保护 10ms CPU 与载荷预算）
const RETRY_BATCH_SIZE = 3;   // 自动补刷/失败重试使用更小批次，提高成功率防超时
const MAX_STREAM_DROP_RETRIES = 2;
const MAX_TRANSIENT_ERR_RETRIES = 1;

class Scheduler {
  private concurrency: number = 5;
  private pollIntervalSec: number = 180; // 默认 180 秒拉取周期
  private isRunning: boolean = false;
  private activeBatchStreams: number = 0;
  private activeJobs: number = 0;
  private queue: string[] = []; // 待拉取账号 ID 队列
  private queuedSet: Set<string> = new Set(); // O(1) 队列去重哈希集
  private inFlightSet: Set<string> = new Set(); // 正在拉取的账号集合
  private autoRetryCounts: Map<string, number> = new Map(); // 自动补刷计数（防死循环）
  private smallBatchRetrySet: Set<string> = new Set(); // 需小批安全补刷的账号集合
  private forceDeadCheckIds: Set<string> = new Set();
  private pendingRetryTimers: Set<ReturnType<typeof setTimeout>> = new Set();
  private timer: any = null;
  private listeners: Set<() => void> = new Set();
  private notifyTimer: any = null;

  // 内存级 Access Token 缓存（不落盘，1 小时内免重复 OAuth Refresh）
  private accessTokenCache: Map<string, CachedAccessToken> = new Map();

  // 进度统计
  private progressTotal: number = 0;
  private progressCompleted: number = 0;

  // 页面可见性与多标签页互斥
  private tabId: string = `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now()}`;
  private isPageHidden: boolean = typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false;
  private broadcastChannel: BroadcastChannel | null = null;

  constructor() {
    this.concurrency = 5;
    this.pollIntervalSec = 180;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        const wasHidden = this.isPageHidden;
        this.isPageHidden = document.visibilityState === 'hidden';
        if (wasHidden && !this.isPageHidden && this.isRunning) {
          // 切回前台立即补检一次到期账号
          this.checkPendingAccounts();
        }
        this.notifyImmediate();
      });
    }

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.broadcastChannel = new BroadcastChannel('cf_outlook_sync_v1');
        this.broadcastChannel.onmessage = (evt) => {
          if (evt.data?.type === 'db_changed') {
            this.notify();
          }
        };
      } catch {
        this.broadcastChannel = null;
      }
    }
  }

  public broadcastDbChanged() {
    try {
      this.broadcastChannel?.postMessage({ type: 'db_changed', from: this.tabId });
    } catch {
      // ignore
    }
  }

  public setAccessToken(accountId: string, token?: string, expiresInSec = 3600) {
    if (!token || !accountId) return;
    const ttlMs = Math.max(300, expiresInSec || 3600) * 1000;
    this.accessTokenCache.set(accountId, {
      token,
      expiresAt: Date.now() + ttlMs,
    });
  }

  public getValidAccessToken(accountId: string): string | undefined {
    const entry = this.accessTokenCache.get(accountId);
    if (!entry) return undefined;
    if (Date.now() + TOKEN_BUFFER_MS >= entry.expiresAt) {
      this.accessTokenCache.delete(accountId);
      return undefined;
    }
    return entry.token;
  }

  public getAccessTokensMap(keys?: string[]): Record<string, string> {
    const result: Record<string, string> = {};
    const now = Date.now();
    if (keys && keys.length > 0) {
      for (const k of keys) {
        const tok = this.getValidAccessToken(k);
        if (tok) result[k] = tok;
      }
      return result;
    }
    for (const [k, v] of this.accessTokenCache.entries()) {
      if (now + TOKEN_BUFFER_MS < v.expiresAt) {
        result[k] = v.token;
      } else {
        this.accessTokenCache.delete(k);
      }
    }
    return result;
  }

  public clearAccessTokens() {
    this.accessTokenCache.clear();
  }

  public setConcurrency(limit: number) {
    this.concurrency = Math.max(1, Math.min(25, limit));
  }

  public getConcurrency() {
    return this.concurrency;
  }

  public setPollInterval(seconds: number) {
    this.pollIntervalSec = Math.max(5, Math.min(3600, seconds));
  }

  public getPollInterval(): number {
    return this.pollIntervalSec;
  }

  public subscribe(cb: () => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  // 150ms 节流合并 UI 刷新，避免 SSE 高速推流时 Vue 频繁重渲染
  private notify() {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.notifyImmediate();
    }, 150);
  }

  private notifyImmediate() {
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.listeners.forEach(cb => {
      try {
        cb();
      } catch (e) {
        console.error(e);
      }
    });
  }

  private tryAcquireLeaderLease(): boolean {
    if (typeof localStorage === 'undefined') return true;
    try {
      const now = Date.now();
      const raw = localStorage.getItem(LEADER_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.tabId !== this.tabId && parsed.expiresAt > now) {
          return false;
        }
      }
      localStorage.setItem(LEADER_KEY, JSON.stringify({
        tabId: this.tabId,
        expiresAt: now + LEADER_TTL_MS,
      }));
      return true;
    } catch {
      return true;
    }
  }

  public startAutoPolling(intervalSec?: number) {
    if (intervalSec) {
      this.setPollInterval(intervalSec);
    }
    if (this.timer) clearInterval(this.timer);
    this.isRunning = true;
    this.checkPendingAccounts();

    // 调度心跳每 5 秒检查一次，合并到期账号走 SSE 批处理
    this.timer = setInterval(() => {
      if (this.isRunning) {
        this.checkPendingAccounts();
      }
    }, 5000);
    this.notifyImmediate();
  }

  public stopAutoPolling() {
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.notifyImmediate();
  }

  public isAutoPolling(): boolean {
    return this.isRunning;
  }

  public getRunningCount(): number {
    return this.activeJobs;
  }

  public getProgress(): SyncProgress {
    return {
      active: this.activeJobs > 0 || this.queue.length > 0 || this.pendingRetryTimers.size > 0,
      completed: this.progressCompleted,
      total: this.progressTotal,
      pausedByVisibility: this.isRunning && this.isPageHidden,
    };
  }

  private scheduleAutoRetry(accountIds: string[], delayMs: number) {
    if (accountIds.length === 0) return;
    const t = setTimeout(() => {
      this.pendingRetryTimers.delete(t);
      let added = 0;
      for (const id of accountIds) {
        if (this.enqueue(id, true)) {
          added++;
        }
      }
      if (added > 0) {
        this.progressTotal += added;
        this.notifyImmediate();
        this.processQueue();
      } else if (this.activeJobs === 0 && this.queue.length === 0 && this.pendingRetryTimers.size === 0) {
        this.progressCompleted = 0;
        this.progressTotal = 0;
        this.notifyImmediate();
      }
    }, delayMs);
    this.pendingRetryTimers.add(t);
    this.notifyImmediate();
  }

  // 手动触发全部体检（自动走 SSE 分批流式同步，并在断流/临时失败时自动补刷）
  public async checkAll() {
    const allAccounts = await db.accounts.toArray();
    this.autoRetryCounts.clear();
    let enqueued = 0;
    for (const acc of allAccounts) {
      if (acc.status !== 'dead') {
        if (this.enqueue(acc.id)) enqueued++;
      }
    }
    if (enqueued > 0 && this.activeJobs === 0) {
      this.progressCompleted = 0;
      this.progressTotal = this.queue.length;
    } else if (enqueued > 0) {
      this.progressTotal += enqueued;
    }
    this.processQueue();
  }

  // 一键补刷所有待定 / 失败 / 限流账号（不重刷已正常或已确认失效账号，节省配额）
  public async retryPendingAndFailed(): Promise<number> {
    const allAccounts = await db.accounts.toArray();
    let enqueued = 0;
    for (const acc of allAccounts) {
      if (acc.status === 'idle' || acc.status === 'rate_limited') {
        this.autoRetryCounts.delete(acc.id);
        this.smallBatchRetrySet.add(acc.id);
        if (acc.status === 'rate_limited') {
          await db.accounts.update(acc.id, { status: 'idle', rate_limit_until: undefined });
        }
        if (this.enqueue(acc.id, true)) enqueued++;
      }
    }
    if (enqueued > 0 && this.activeJobs === 0) {
      this.progressCompleted = 0;
      this.progressTotal = this.queue.length;
    } else if (enqueued > 0) {
      this.progressTotal += enqueued;
    }
    if (enqueued > 0) {
      this.processQueue();
    }
    return enqueued;
  }

  // 手动检测单账号
  public async checkAccount(id: string) {
    const acc = await db.accounts.get(id);
    if (!acc) return;
    this.autoRetryCounts.delete(id);
    this.smallBatchRetrySet.add(id);
    if (acc.status === 'dead') {
      await db.accounts.update(id, { status: 'idle', rate_limit_until: undefined });
      this.forceDeadCheckIds.add(id);
    }
    if (this.enqueue(id, true)) {
      if (this.activeJobs === 0) {
        this.progressCompleted = 0;
        this.progressTotal = this.queue.length;
      } else {
        this.progressTotal += 1;
      }
    }
    this.processQueue();
  }

  public async checkAccounts(ids: string[]): Promise<number> {
    const uniqueIds = Array.from(new Set(ids));
    if (uniqueIds.length === 0) return 0;

    const accounts = (await db.accounts.bulkGet(uniqueIds))
      .filter((account): account is OutlookAccount => Boolean(account));
    const resetAccounts = accounts.filter(account => account.status === 'dead' || account.status === 'rate_limited');
    if (resetAccounts.length > 0) {
      await db.accounts.bulkUpdate(resetAccounts.map(account => ({
        key: account.id,
        changes: { status: 'idle' as const, rate_limit_until: undefined },
      })));
    }

    let enqueued = 0;
    for (const account of accounts) {
      this.autoRetryCounts.delete(account.id);
      if (account.status === 'dead') this.forceDeadCheckIds.add(account.id);
      if (this.enqueue(account.id, true)) enqueued++;
    }

    if (enqueued > 0 && this.activeJobs === 0) {
      this.progressCompleted = 0;
      this.progressTotal = this.queue.length;
    } else if (enqueued > 0) {
      this.progressTotal += enqueued;
    }
    if (enqueued > 0) this.processQueue();
    return enqueued;
  }

  public enqueue(accountId: string, highPriority = false): boolean {
    if (this.queuedSet.has(accountId) || this.inFlightSet.has(accountId)) return false;
    this.queuedSet.add(accountId);
    if (highPriority) {
      this.queue.unshift(accountId);
    } else {
      this.queue.push(accountId);
    }
    return true;
  }

  private async checkPendingAccounts() {
    // 页面不可见时暂停自动后台轮询，切回前台自动补刷（省 Workers & D1 配额）
    if (this.isPageHidden) return;
    // 多标签页互斥：仅主标签页执行自动定时轮询
    if (!this.tryAcquireLeaderLease()) return;

    const now = Date.now();
    const accounts = await db.accounts.toArray();
    let newlyEnqueued = 0;

    for (const acc of accounts) {
      if (acc.status === 'dead' || this.queuedSet.has(acc.id) || this.inFlightSet.has(acc.id)) continue;

      if (acc.status === 'rate_limited') {
        if (acc.rate_limit_until && now < acc.rate_limit_until) {
          continue;
        } else {
          await db.accounts.update(acc.id, { status: 'idle', rate_limit_until: undefined });
        }
      }

      const lastCheck = acc.last_checked_at || 0;
      const baseInterval = this.pollIntervalSec * 1000;
      let interval = baseInterval;

      if (acc.latest_code_time) {
        const codeAge = now - new Date(acc.latest_code_time).getTime();
        if (codeAge < 180000) {
          // 最近 3 分钟有验证码的账号提速至 30 秒（合并到 SSE 批内，不再高频单号轰炸）
          interval = Math.min(30000, baseInterval);
        }
      }

      if (now - lastCheck >= interval) {
        if (this.enqueue(acc.id)) newlyEnqueued++;
      }
    }

    if (newlyEnqueued > 0) {
      if (this.activeJobs === 0) {
        this.progressCompleted = 0;
        this.progressTotal = this.queue.length;
      } else {
        this.progressTotal += newlyEnqueued;
      }
    }

    this.processQueue();
  }

  private async processQueue() {
    const token = getStoredToken();

    // 已登录模式：走 POST /api/accounts/sync-stream 批量 SSE 流（每批最多 15 账号 = 1 次 Worker 请求）
    if (token) {
      const maxConcurrentStreams = Math.min(3, Math.max(1, Math.ceil(this.concurrency / 5)));

      while (this.activeBatchStreams < maxConcurrentStreams && this.queue.length > 0) {
        const batchAccounts: OutlookAccount[] = [];
        let targetBatchSize = WARM_BATCH_SIZE;

        while (this.queue.length > 0 && batchAccounts.length < targetBatchSize) {
          const nextId = this.queue.shift();
          if (!nextId) break;
          this.queuedSet.delete(nextId);

          if (this.inFlightSet.has(nextId)) continue;
          const acc = await db.accounts.get(nextId);
          if (!acc || acc.status === 'dead') continue;

          // 补刷账号采用更小批次(3)保稳；尚未同步过的首次冷账号收紧到 6 保护 10ms CPU
          if (this.smallBatchRetrySet.has(acc.id) && targetBatchSize > RETRY_BATCH_SIZE) {
            targetBatchSize = RETRY_BATCH_SIZE;
          } else if (!acc.last_email_received_at && !acc.last_checked_at && targetBatchSize > COLD_BATCH_SIZE) {
            targetBatchSize = COLD_BATCH_SIZE;
          }

          this.inFlightSet.add(acc.id);
          batchAccounts.push(acc);
        }

        if (batchAccounts.length === 0) continue;

        this.activeBatchStreams++;
        this.activeJobs += batchAccounts.length;
        this.notifyImmediate();

        this.runBatchSSE(batchAccounts).finally(() => {
          this.activeBatchStreams--;
          this.activeJobs = Math.max(0, this.activeJobs - batchAccounts.length);
          for (const a of batchAccounts) {
            this.inFlightSet.delete(a.id);
            this.forceDeadCheckIds.delete(a.id);
          }
          if (this.activeJobs === 0 && this.queue.length === 0 && this.pendingRetryTimers.size === 0) {
            this.progressCompleted = 0;
            this.progressTotal = 0;
          }
          this.notifyImmediate();
          this.processQueue();
        });
      }
      return;
    }

    // 未登录纯离线降级模式：并发直调 /api/mail/list
    while (this.activeJobs < this.concurrency && this.queue.length > 0) {
      const nextId = this.queue.shift();
      if (!nextId) break;
      this.queuedSet.delete(nextId);

      const account = await db.accounts.get(nextId);
      if (!account || account.status === 'dead') continue;

      this.inFlightSet.add(account.id);
      this.activeJobs++;
      this.notify();

      this.runDirectAccountJob(account).finally(() => {
        this.activeJobs = Math.max(0, this.activeJobs - 1);
        this.inFlightSet.delete(account.id);
        this.forceDeadCheckIds.delete(account.id);
        this.progressCompleted++;
        if (this.activeJobs === 0 && this.queue.length === 0) {
          this.progressCompleted = 0;
          this.progressTotal = 0;
        }
        this.notify();
        this.processQueue();
      });
    }
  }

  private async runBatchSSE(batchAccounts: OutlookAccount[]) {
    const accountIds = batchAccounts.map(a => a.id);
    const originalStatusById = new Map<string, OutlookAccount['status']>();
    for (const acc of batchAccounts) {
      originalStatusById.set(acc.id, acc.status);
    }

    // 批量更新本地状态为 fetching
    await db.accounts.bulkPut(
      batchAccounts.map(a => ({ ...a, status: 'fetching' as const }))
    );
    this.notify();

    const completedIds = new Set<string>();
    const remainingFromServer: string[] = [];
    const transientRetryIds: string[] = [];

    try {
      const accessTokens = this.getAccessTokensMap(accountIds);
      await apiStreamPost(
        '/api/accounts/sync-stream',
        {
          account_ids: accountIds,
          access_tokens: accessTokens,
          retry_dead_ids: accountIds.filter(id => this.forceDeadCheckIds.has(id)),
        },
        async (eventName, payload) => {
          if (eventName === 'account') {
            const evt = payload as SyncStreamAccountEvent;
            if (!evt?.account?.id) return;

            completedIds.add(evt.account.id);
            this.progressCompleted++;

            if (evt.access_token) {
              this.setAccessToken(evt.account.id, evt.access_token, evt.expires_in || 3600);
            }

            // 合并写入增量新邮件，保留本地已缓存的 body_html / raw_headers
            if (Array.isArray(evt.emails) && evt.emails.length > 0) {
              const incomingIds = evt.emails.map(m => m.id);
              const existingRows = await db.emails.bulkGet(incomingIds);
              const existingMap = new Map<string, StoredEmail>();
              for (const row of existingRows) {
                if (row) existingMap.set(row.id, row);
              }

              const toPut: StoredEmail[] = evt.emails.map(m => {
                const prev = existingMap.get(m.id);
                return {
                  id: m.id,
                  account_email: m.account_email.toLowerCase(),
                  subject: m.subject,
                  sender_name: m.sender_name,
                  sender_address: m.sender_address,
                  received_at: m.received_at,
                  body_preview: m.body_preview,
                  body_html: prev?.body_html || m.body_html,
                  body_loaded: prev?.body_loaded || Boolean(prev?.body_html || m.body_html),
                  has_body: Boolean(m.has_body ?? (prev?.body_html || m.body_html)),
                  extracted_code: m.extracted_code || prev?.extracted_code,
                  is_junk: Boolean(m.is_junk),
                  is_read: prev ? prev.is_read : Boolean(m.is_read),
                  raw_headers: prev?.raw_headers,
                };
              });
              await db.emails.bulkPut(toPut);
            }

            // 计算精准的本地未读数并更新账号记录
            const acc = evt.account;
            const normalizedStatus = acc.status === 'empty' ? 'active' : acc.status;
            const localUnread = await db.emails
              .where('account_email')
              .equals(String(acc.email || '').toLowerCase())
              .and(e => !e.is_read)
              .count();

            await db.accounts.update(acc.id, {
              refresh_token: acc.refresh_token,
              client_id: acc.client_id,
              status: normalizedStatus,
              dead_reason: acc.dead_reason,
              rate_limit_until: acc.rate_limit_until,
              last_checked_at: acc.last_checked_at || Date.now(),
              last_email_received_at: acc.last_email_received_at,
              unread_count: localUnread,
              latest_code: acc.latest_code,
              latest_code_time: acc.latest_code_time,
            });

            // 同步成功或明确死号则清除重试记录；非死号临时报错自动补刷 1 次
            if (normalizedStatus === 'active' || normalizedStatus === 'dead') {
              this.autoRetryCounts.delete(acc.id);
              this.smallBatchRetrySet.delete(acc.id);
            } else if (normalizedStatus === 'idle' && evt.error) {
              const tries = this.autoRetryCounts.get(acc.id) || 0;
              if (tries < MAX_TRANSIENT_ERR_RETRIES) {
                this.autoRetryCounts.set(acc.id, tries + 1);
                this.smallBatchRetrySet.add(acc.id);
                transientRetryIds.push(acc.id);
              }
            }

            this.notify();
            this.broadcastDbChanged();
          } else if (eventName === 'done') {
            const doneEvt = payload as SyncStreamDoneEvent;
            if (Array.isArray(doneEvt?.remaining_ids) && doneEvt.remaining_ids.length > 0) {
              remainingFromServer.push(...doneEvt.remaining_ids);
            }
          }
        }
      );

      // 恢复未被本次流覆盖的账号状态
      const remainingSet = new Set(remainingFromServer);
      const droppedRetryIds: string[] = [];

      for (const acc of batchAccounts) {
        if (!completedIds.has(acc.id)) {
          const prevStatus = originalStatusById.get(acc.id) || 'idle';
          await db.accounts.update(acc.id, {
            status: prevStatus === 'fetching' ? 'idle' : prevStatus,
          });
          // 若非服务端主动熔断 remaining_ids，说明流中途被切断（如 Worker 1102/网络中断），降批自动补刷
          if (!remainingSet.has(acc.id)) {
            const tries = this.autoRetryCounts.get(acc.id) || 0;
            if (tries < MAX_STREAM_DROP_RETRIES) {
              this.autoRetryCounts.set(acc.id, tries + 1);
              this.smallBatchRetrySet.add(acc.id);
              droppedRetryIds.push(acc.id);
            }
          }
        }
      }

      if (remainingFromServer.length > 0) {
        // 先解除 inFlight 再放回队首供下一批立即接力
        for (const rid of remainingFromServer) {
          this.inFlightSet.delete(rid);
          if (!this.queuedSet.has(rid)) {
            this.queuedSet.add(rid);
            this.queue.unshift(rid);
          }
        }
      }

      if (droppedRetryIds.length > 0) {
        this.scheduleAutoRetry(droppedRetryIds, 1500);
      }
      if (transientRetryIds.length > 0) {
        this.scheduleAutoRetry(transientRetryIds, 2000);
      }
    } catch (err) {
      console.warn('[SSE Batch Sync Error]', err);
      const retryAfterErrIds: string[] = [];
      for (const acc of batchAccounts) {
        if (!completedIds.has(acc.id)) {
          const prevStatus = originalStatusById.get(acc.id) || 'idle';
          await db.accounts.update(acc.id, {
            status: prevStatus === 'fetching' ? 'idle' : prevStatus,
          });
          const tries = this.autoRetryCounts.get(acc.id) || 0;
          if (tries < MAX_STREAM_DROP_RETRIES) {
            this.autoRetryCounts.set(acc.id, tries + 1);
            this.smallBatchRetrySet.add(acc.id);
            retryAfterErrIds.push(acc.id);
          }
        }
      }
      if (retryAfterErrIds.length > 0) {
        this.scheduleAutoRetry(retryAfterErrIds, 1800);
      }
    }
  }

  private async runDirectAccountJob(account: OutlookAccount) {
    const now = Date.now();

    try {
      await db.accounts.update(account.id, { status: 'fetching' });
      this.notify();

      const payload: MailListRequest = {
        refresh_token: account.refresh_token,
        client_id: account.client_id,
        top: 25,
        include_junk: true,
        since: account.last_email_received_at,
      };

      const resp = await fetch('/api/mail/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await resp.json().catch(() => ({}))) as (MailListResponse & {
        retry_after?: number;
        is_dead?: boolean;
        requires_reauth?: boolean;
        configuration_error?: boolean;
      });

      if (resp.status === 429 || data.error?.includes('429')) {
        const retrySec = data.retry_after || 30;
        await db.accounts.update(account.id, {
          status: 'rate_limited',
          rate_limit_until: now + retrySec * 1000,
          last_checked_at: now,
        });
        return;
      }

      if (!resp.ok || !data.success) {
        const isDead = data.is_dead || /AADSTS50173|AADSTS700082|AADSTS700084/i.test(data.error || '');
        await db.accounts.update(account.id, {
          status: isDead ? 'dead' : 'idle',
          dead_reason: isDead || data.requires_reauth || data.configuration_error
            ? (data.error || 'Refresh token rejected; verify Client ID and reauthorize the mailbox.')
            : undefined,
          last_checked_at: now,
        });
        return;
      }

      const updates: Partial<OutlookAccount> = {
        last_checked_at: now,
        dead_reason: undefined,
      };

      if (data.new_refresh_token && data.new_refresh_token !== account.refresh_token) {
        updates.refresh_token = data.new_refresh_token;
      }
      if (data.client_id) {
        updates.client_id = data.client_id;
      }

      const messages = data.messages || [];
      updates.status = 'active';

      let latestFoundCode: string | undefined = account.latest_code;
      let latestCodeTime: string | undefined = account.latest_code_time;
      let maxReceivedAt: string | undefined = account.last_email_received_at;

      const emailsToSave: StoredEmail[] = [];
      for (const m of messages) {
        const subject = m.subject || '(无主题)';
        const preview = m.bodyPreview || '';
        const html = m.body?.content || '';
        const code = extractVerificationCode(subject, preview, html);
        const emailDate = m.receivedDateTime || new Date().toISOString();

        if (code && (!latestCodeTime || new Date(emailDate).getTime() >= new Date(latestCodeTime).getTime())) {
          latestFoundCode = code;
          latestCodeTime = emailDate;
        }
        if (!maxReceivedAt || emailDate > maxReceivedAt) {
          maxReceivedAt = emailDate;
        }

        emailsToSave.push({
          id: m.id,
          account_email: account.email.toLowerCase(),
          subject,
          sender_name: m.from?.emailAddress?.name || '',
          sender_address: m.from?.emailAddress?.address || '',
          received_at: emailDate,
          body_preview: preview,
          body_html: html,
          body_loaded: true,
          has_body: html.length > 0,
          extracted_code: code,
          is_junk: Boolean(m.__is_junk),
          is_read: Boolean(m.isRead),
          raw_headers: m.internetMessageHeaders,
        });
      }

      if (latestFoundCode) {
        updates.latest_code = latestFoundCode;
        updates.latest_code_time = latestCodeTime;
      }
      if (maxReceivedAt) {
        updates.last_email_received_at = maxReceivedAt;
      }

      if (emailsToSave.length > 0) {
        const existingList = await db.emails.bulkGet(emailsToSave.map(e => e.id));
        for (let i = 0; i < emailsToSave.length; i++) {
          const ex = existingList[i];
          if (ex) emailsToSave[i].is_read = ex.is_read;
        }
        await db.emails.bulkPut(emailsToSave);
      }

      const totalUnread = await db.emails.where('account_email').equals(account.email.toLowerCase()).and(e => !e.is_read).count();
      updates.unread_count = totalUnread;

      await db.accounts.update(account.id, updates);
    } catch (err: any) {
      console.error(`Error syncing account ${account.email}:`, err);
      await db.accounts.update(account.id, {
        status: 'idle',
        last_checked_at: now,
      });
    } finally {
      this.notify();
    }
  }
}

export const scheduler = new Scheduler();
