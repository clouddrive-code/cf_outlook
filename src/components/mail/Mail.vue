<template>
  <div class="flex flex-col h-screen h-[100dvh] w-full overflow-hidden bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100">
    <!-- 顶部极简导航栏 -->
    <header class="h-12 border-b border-zinc-200 dark:border-zinc-800 px-2.5 sm:px-4 flex items-center justify-between gap-2 bg-zinc-50/80 dark:bg-zinc-900/50 backdrop-blur-sm shrink-0 select-none">
      <div class="flex items-center space-x-2 min-w-0">
        <!-- 手机端导航抽屉开关 -->
        <button
          @click="mobileNavOpen = !mobileNavOpen"
          class="lg:hidden relative p-1.5 -ml-1 rounded-lg text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 transition shrink-0"
          aria-label="打开导航菜单"
          title="打开导航与同步菜单"
          data-testid="mobile-menu-btn"
        >
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"></path>
          </svg>
          <span
            v-if="runningJobs > 0"
            class="absolute top-1 right-1 w-2 h-2 rounded-full bg-blue-500 animate-pulse"
          ></span>
        </button>

        <div class="flex items-center space-x-1.5 sm:space-x-2 min-w-0">
          <span class="text-lg sm:text-xl shrink-0">⚡</span>
          <span class="font-bold text-xs sm:text-sm tracking-tight bg-gradient-to-r from-blue-600 to-indigo-600 bg-clip-text text-transparent truncate">
            <span class="hidden sm:inline">Outlook 批量邮箱工作台</span>
            <span class="sm:hidden">{{ mobileHeaderTitle }}</span>
          </span>
        </div>
      </div>

      <div class="flex items-center space-x-1 sm:space-x-2.5 shrink-0">
        <!-- 统计微标 -->
        <div class="hidden md:flex items-center space-x-2 text-xs text-zinc-500 mr-2">
          <span>总邮箱: <b class="text-zinc-800 dark:text-zinc-200 font-mono tabular-nums">{{ accounts.length }}</b></span>
          <span>·</span>
          <span>总邮件: <b class="text-zinc-800 dark:text-zinc-200 font-mono tabular-nums">{{ allEmails.length }}</b></span>
        </div>

        <!-- 用户登录与权限身份区域 -->
        <template v-if="currentUser">
          <div class="flex items-center space-x-1.5 px-2 sm:px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800/80 text-xs font-medium max-w-[96px] sm:max-w-none">
            <span class="text-zinc-700 dark:text-zinc-200 font-semibold truncate">{{ currentUser.username }}</span>
            <span
              v-if="currentUser.role === 'admin'"
              class="hidden sm:inline-block text-[10px] px-1.5 py-0.2 rounded-full font-bold bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 shrink-0"
            >
              管理员
            </span>
            <span
              v-else
              class="hidden sm:inline-block text-[10px] px-1.5 py-0.2 rounded-full font-medium bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 shrink-0"
            >
              普通用户
            </span>
          </div>

          <button
            v-if="currentUser.role === 'admin'"
            @click="showAdminModal = true"
            class="px-2 py-1 rounded-lg text-xs font-medium bg-purple-50 dark:bg-purple-950/60 hover:bg-purple-100 dark:hover:bg-purple-900 border border-purple-200 dark:border-purple-800 text-purple-700 dark:text-purple-300 transition flex items-center space-x-1 shrink-0"
            title="打开用户管理"
          >
            <span>🛡️</span>
            <span class="hidden sm:inline">用户管理</span>
          </button>

          <button
            @click="showPasswordModal = true"
            class="p-1.5 rounded-lg text-xs text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shrink-0"
            title="修改个人密码"
          >
            <span>🔑</span>
          </button>

          <button
            @click="handleLogout"
            class="p-1.5 rounded-lg text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition shrink-0"
            title="退出当前账号"
          >
            <span>🚪</span>
          </button>
        </template>

        <template v-else>
          <button
            @click="showAuthModal = true"
            class="px-2.5 sm:px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium transition shadow-sm shrink-0"
          >
            登录 / 注册
          </button>
        </template>

        <div class="hidden sm:block h-4 w-[1px] bg-zinc-200 dark:bg-zinc-800 my-auto"></div>

        <button
          @click="toggleDarkMode"
          class="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition text-sm shrink-0"
          :title="isDark ? '切换亮色模式' : '切换暗黑模式'"
        >
          <span v-if="isDark">☀️</span>
          <span v-else>🌙</span>
        </button>
      </div>
    </header>

    <!-- 响应式三栏主布局工作台（桌面端固定三栏，手机/平板端自动切换为抽屉导航 + 列表/详情单栏钻取） -->
    <main class="flex-1 flex overflow-hidden relative">
      <!-- 手机端导航抽屉遮罩层 -->
      <div
        v-if="mobileNavOpen"
        @click="mobileNavOpen = false"
        class="fixed inset-0 z-30 bg-black/50 backdrop-blur-[1px] lg:hidden"
        data-testid="mobile-drawer-backdrop"
      ></div>

      <!-- 栏 1: 左侧导航栏与账号选择（桌面端常驻，手机端滑出抽屉） -->
      <aside
        class="fixed inset-y-0 left-0 z-40 w-[280px] max-w-[85vw] flex flex-col h-full bg-zinc-50 dark:bg-zinc-900 shadow-2xl lg:shadow-none transform transition-transform duration-200 ease-out lg:static lg:translate-x-0 lg:w-64 lg:shrink-0 lg:bg-zinc-50/50 lg:dark:bg-zinc-900/30"
        :class="mobileNavOpen ? 'translate-x-0 visible' : '-translate-x-full invisible lg:visible'"
        data-testid="mobile-nav-drawer"
      >
        <!-- 手机端抽屉顶栏 -->
        <div class="flex lg:hidden items-center justify-between px-3 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-white/90 dark:bg-zinc-950/80 shrink-0">
          <div class="flex items-center space-x-2 text-xs font-bold text-zinc-800 dark:text-zinc-100">
            <span>⚡</span>
            <span>工作台导航</span>
          </div>
          <button
            @click="mobileNavOpen = false"
            class="p-1 rounded-md text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm"
            aria-label="关闭导航菜单"
            data-testid="mobile-drawer-close"
          >
            ✕
          </button>
        </div>

        <AccountSwitcher
          :accounts="accounts"
          :selectedAccount="selectedAccount"
          :totalUnread="totalUnreadCount"
          @select="handleSelectAccount"
        />

        <MailNav
          class="flex-1 min-h-0 overflow-hidden"
          :activeFolder="activeFolder"
          :accounts="accounts"
          :unreadCount="totalUnreadCount"
          :codeCount="totalCodeCount"
          :junkCount="totalJunkCount"
          :isPolling="isPolling"
          :concurrency="concurrency"
          :pollInterval="pollInterval"
          :runningJobs="runningJobs"
          :syncProgress="syncProgress"
          @update:activeFolder="handleSelectFolder"
          @update:concurrency="handleSetConcurrency"
          @update:pollInterval="handleSetPollInterval"
          @toggle-polling="handleTogglePolling"
          @open-import="mobileNavOpen = false; showImportModal = true"
          @open-export="mobileNavOpen = false; showExportModal = true"
          @check-all="mobileNavOpen = false; handleCheckAll()"
          @retry-pending="mobileNavOpen = false; handleRetryPending()"
          @purge-dead="mobileNavOpen = false; handlePurgeDead()"
        />
      </aside>

      <!-- 栏 2 & 3 主展示区 -->
      <template v-if="activeFolder === 'accounts'">
        <div class="flex-1 min-w-0 h-full overflow-hidden">
          <AccountManager
            :accounts="accounts"
            :runningJobs="runningJobs"
            @check-one="handleCheckOne"
            @check-selected="handleCheckSelected"
            @retry-pending="handleRetryPending"
            @delete="handleDeleteAccount"
            @delete-selected="handleDeleteSelectedAccounts"
            @tags-updated="handleTagsUpdated"
          />
        </div>
      </template>

      <template v-else>
        <!-- 栏 2: 中间邮件卡片列表（手机端未选邮件时全宽显示，选中邮件后退让给正文阅读） -->
        <section
          class="w-full lg:w-80 xl:w-96 shrink-0 h-full overflow-hidden flex-col"
          :class="selectedEmail ? 'hidden lg:flex' : 'flex'"
        >
          <MailList
            :emails="displayedEmails"
            :selectedEmail="selectedEmail"
            :isRefreshing="isAccountRefreshing"
            :isBatchBusy="isBatchBusy"
            :batchStatus="batchStatus"
            :scopeKey="mailScopeKey"
            @select="handleSelectEmail"
            @refresh-current="handleRefreshCurrent"
            @batch-read="handleBatchRead"
            @batch-delete="handleBatchDelete"
            @mark-all-read="handleMarkAllRead"
            @delete-all="handleDeleteAll"
          />
        </section>

        <!-- 栏 3: 右侧正文沙箱阅读面板（手机端选中邮件时全宽显示，带返回列表按钮） -->
        <section
          class="flex-1 min-w-0 h-full overflow-hidden flex-col"
          :class="selectedEmail ? 'flex' : 'hidden lg:flex'"
        >
          <MailDisplay
            :email="selectedEmail"
            :loadingBody="loadingEmailBody"
            @back="selectedEmail = null"
            @toggle-read="handleToggleRead"
            @delete="handleDeleteEmail"
          />
        </section>
      </template>
    </main>

    <!-- 弹窗 1: 用户认证模态框 -->
    <AuthModal
      :show="showAuthModal"
      @login-success="handleLoginSuccess"
    />

    <!-- 弹窗 2: 管理员管控面板 -->
    <AdminPanelModal
      :show="showAdminModal"
      :currentUserId="currentUser?.id || ''"
      @close="showAdminModal = false"
    />

    <!-- 弹窗 3: 修改个人密码 -->
    <ChangePasswordModal
      :show="showPasswordModal"
      @close="showPasswordModal = false"
      @success="showToast('密码已成功修改！')"
    />

    <!-- 弹窗 4: 批量导入凭证 -->
    <ImportModal
      :show="showImportModal"
      @close="showImportModal = false"
      @imported="handleImported"
    />

    <!-- 弹窗 5: 导出滚动凭证 -->
    <ExportModal
      :show="showExportModal"
      :accounts="accounts"
      @close="showExportModal = false"
    />

    <!-- Toast 提示气泡 -->
    <transition name="fade">
      <div
        v-if="toastMessage"
        class="fixed bottom-4 left-4 right-4 sm:left-auto sm:bottom-6 sm:right-6 z-50 px-4 py-2.5 rounded-lg shadow-xl text-xs font-medium flex items-center justify-center sm:justify-start space-x-2 bg-zinc-900 text-white dark:bg-white dark:text-zinc-900 border border-zinc-700/50 sm:max-w-md"
      >
        <span>{{ toastMessage }}</span>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { db, type OutlookAccount, type StoredEmail } from '../../db';
import { scheduler, type SyncProgress } from '../../services/scheduler';
import { api, getStoredToken, setStoredToken } from '../../services/apiClient';
import type {
  BootstrapResponse,
  BatchEmailActionResponse,
  BatchProgressStatus,
  EmailFilterParams,
  RemoteSyncSummary
} from '../../types/api';

import AccountSwitcher from './AccountSwitcher.vue';
import MailNav from './MailNav.vue';
import MailList from './MailList.vue';
import MailDisplay from './MailDisplay.vue';
import AccountManager from './AccountManager.vue';
import ImportModal from '../modals/ImportModal.vue';
import ExportModal from '../modals/ExportModal.vue';
import AuthModal from '../modals/AuthModal.vue';
import AdminPanelModal from '../modals/AdminPanelModal.vue';
import ChangePasswordModal from '../modals/ChangePasswordModal.vue';

// 用户状态与弹窗
const currentUser = ref<any>(null);
const showAuthModal = ref(false);
const showAdminModal = ref(false);
const showPasswordModal = ref(false);

// 账号与邮件状态
const accounts = ref<OutlookAccount[]>([]);
const allEmails = ref<StoredEmail[]>([]);
const selectedAccount = ref<OutlookAccount | null>(null);
const selectedEmail = ref<StoredEmail | null>(null);
const activeFolder = ref<'inbox' | 'code_radar' | 'junk' | 'accounts'>('inbox');
const loadingEmailBody = ref(false);
const isBatchBusy = ref(false);
const batchStatus = ref<BatchProgressStatus | null>(null);
let batchElapsedTimer: ReturnType<typeof setInterval> | null = null;

function startBatchProgress(action: 'read' | 'unread' | 'delete', label: string, total: number, stage: string) {
  stopBatchProgress();
  const startedAt = Date.now();
  batchStatus.value = {
    active: true,
    action,
    label,
    stage,
    processed: 0,
    total,
    round: 1,
    elapsedSec: 0,
  };
  batchElapsedTimer = setInterval(() => {
    if (batchStatus.value?.active) {
      batchStatus.value = {
        ...batchStatus.value,
        elapsedSec: Math.max(1, Math.floor((Date.now() - startedAt) / 1000)),
      };
    }
  }, 1000);
}

function updateBatchProgress(patch: Partial<BatchProgressStatus>) {
  if (!batchStatus.value) return;
  batchStatus.value = { ...batchStatus.value, ...patch };
}

function stopBatchProgress() {
  if (batchElapsedTimer) {
    clearInterval(batchElapsedTimer);
    batchElapsedTimer = null;
  }
  batchStatus.value = null;
}

// 调度器状态
const isPolling = ref(false);
const concurrency = ref(5);
const pollInterval = ref(180);
const runningJobs = ref(0);
const isAccountRefreshing = ref(false);
const syncProgress = ref<SyncProgress>({ active: false, completed: 0, total: 0, pausedByVisibility: false });

// 弹窗与移动端导航状态
const showImportModal = ref(false);
const showExportModal = ref(false);
const mobileNavOpen = ref(false);
const toastMessage = ref<string | null>(null);

const mobileHeaderTitle = computed(() => {
  if (activeFolder.value === 'accounts') return '账号管理';
  if (activeFolder.value === 'code_radar') return '验证码雷达';
  if (activeFolder.value === 'junk') return '垃圾邮件';
  return selectedAccount.value ? selectedAccount.value.email : '收件箱';
});

// 暗黑模式
const isDark = ref(false);

// 单封自动已读短防抖合并队列（快速点看多封只发 1 次 batch-read Worker 请求）
const pendingAutoReadIds = new Set<string>();
let autoReadFlushTimer: ReturnType<typeof setTimeout> | null = null;

function toggleDarkMode() {
  isDark.value = !isDark.value;
  if (isDark.value) {
    document.documentElement.classList.add('dark');
    localStorage.setItem('theme', 'dark');
  } else {
    document.documentElement.classList.remove('dark');
    localStorage.setItem('theme', 'light');
  }
}

const mailScopeKey = computed(() => `${selectedAccount.value?.id || 'all'}::${activeFolder.value}`);

// 筛选出的邮件列表
const displayedEmails = computed(() => {
  let list = allEmails.value;

  if (selectedAccount.value) {
    list = list.filter(e => e.account_email === selectedAccount.value!.email.toLowerCase());
  }

  if (activeFolder.value === 'code_radar') {
    list = list.filter(e => Boolean(e.extracted_code));
  } else if (activeFolder.value === 'junk') {
    list = list.filter(e => e.is_junk);
  } else if (activeFolder.value === 'inbox') {
    list = list.filter(e => !e.is_junk);
  }

  return list;
});

const totalUnreadCount = computed(() => allEmails.value.filter(e => !e.is_read && !e.is_junk).length);
const totalCodeCount = computed(() => allEmails.value.filter(e => Boolean(e.extracted_code)).length);
const totalJunkCount = computed(() => allEmails.value.filter(e => e.is_junk).length);

// 重新加载本地数据库数据
async function loadData() {
  accounts.value = await db.accounts.toArray();
  allEmails.value = await db.emails.orderBy('received_at').reverse().toArray();

  if (selectedEmail.value) {
    const stillExists = allEmails.value.find(e => e.id === selectedEmail.value!.id);
    selectedEmail.value = stillExists || null;
  }
}

/**
 * 单次聚合初始化 (/api/bootstrap)：替代原来的 /auth/me + /accounts + /emails 三次串行请求
 * 并保留本地 IndexedDB 已缓存的 body_html / raw_headers，免重复按需加载
 */
async function bootstrapFromRemote(): Promise<boolean> {
  const token = getStoredToken();
  if (!token) return false;

  try {
    const res = await api.get<BootstrapResponse>('/api/bootstrap');
    if (!res.success || !res.user) return false;

    currentUser.value = res.user;

    // 1. 同步账号
    if (Array.isArray(res.accounts)) {
      const mappedAccounts: OutlookAccount[] = res.accounts.map((item: any) => ({
        id: item.id,
        email: item.email,
        password: item.password,
        refresh_token: item.refresh_token,
        client_id: item.client_id,
        status: item.status as any,
        dead_reason: item.dead_reason,
        rate_limit_until: item.rate_limit_until,
        last_checked_at: item.last_checked_at,
        last_email_received_at: item.last_email_received_at,
        unread_count: item.unread_count,
        latest_code: item.latest_code,
        latest_code_time: item.latest_code_time,
        tags: item.tags ? (typeof item.tags === 'string' ? JSON.parse(item.tags) : item.tags) : [],
        created_at: item.created_at,
      }));
      await db.accounts.clear();
      await db.accounts.bulkPut(mappedAccounts);
    }

    // 2. 同步轻量邮件列表（保留本地已缓存的正文与报头）
    if (Array.isArray(res.emails)) {
      const existingEmails = await db.emails.toArray();
      const bodyCacheMap = new Map<string, { body_html?: string; raw_headers?: any; body_loaded?: boolean }>();
      for (const ex of existingEmails) {
        if (ex.body_loaded || ex.body_html) {
          bodyCacheMap.set(ex.id, {
            body_html: ex.body_html,
            raw_headers: ex.raw_headers,
            body_loaded: ex.body_loaded || Boolean(ex.body_html),
          });
        }
      }

      const mappedEmails: StoredEmail[] = res.emails.map((m: any) => {
        const cached = bodyCacheMap.get(m.id);
        const parsedHeaders = m.raw_headers
          ? (typeof m.raw_headers === 'string' ? JSON.parse(m.raw_headers) : m.raw_headers)
          : cached?.raw_headers;
        const html = m.body_html || cached?.body_html;
        return {
          id: m.id,
          account_email: String(m.account_email || '').toLowerCase(),
          subject: m.subject,
          sender_name: m.sender_name,
          sender_address: m.sender_address,
          received_at: m.received_at,
          body_preview: m.body_preview,
          body_html: html,
          body_loaded: Boolean(m.body_html || cached?.body_loaded),
          has_body: Boolean(m.has_body ?? html),
          extracted_code: m.extracted_code,
          is_junk: Boolean(m.is_junk),
          is_read: Boolean(m.is_read),
          raw_headers: parsedHeaders,
        };
      });

      await db.emails.clear();
      await db.emails.bulkPut(mappedEmails);
    }

    await loadData();
    return true;
  } catch (err) {
    console.warn('Bootstrap from remote failed:', err);
    return false;
  }
}

function showToast(msg: string, duration = 3000) {
  toastMessage.value = msg;
  setTimeout(() => {
    if (toastMessage.value === msg) toastMessage.value = null;
  }, duration);
}

// 登录成功回调
async function handleLoginSuccess(user: any) {
  currentUser.value = user;
  showAuthModal.value = false;
  showToast(`欢迎回来，${user.username}！`);
  await bootstrapFromRemote();
}

function handleTagsUpdated(_data: { accountId: string; tags: string[] }) {
  showToast('标签注释已更新！');
  loadData();
}

// 退出登录
async function handleLogout() {
  if (!confirm('确定要退出当前账号吗？')) return;
  scheduler.stopAutoPolling();
  scheduler.clearAccessTokens();
  setStoredToken(null);
  currentUser.value = null;
  accounts.value = [];
  allEmails.value = [];
  await db.accounts.clear();
  await db.emails.clear();
  selectedAccount.value = null;
  selectedEmail.value = null;
  showAuthModal.value = true;
  showToast('已安全退出登录');
}

// 交互处理
function handleSelectAccount(account: OutlookAccount | null) {
  selectedAccount.value = account;
  selectedEmail.value = null;
  mobileNavOpen.value = false;
}

function handleSelectFolder(folder: 'inbox' | 'code_radar' | 'junk' | 'accounts') {
  activeFolder.value = folder;
  selectedEmail.value = null;
  mobileNavOpen.value = false;
}

function queueAutoRead(emailId: string) {
  if (!getStoredToken()) return;
  pendingAutoReadIds.add(emailId);
  if (autoReadFlushTimer) clearTimeout(autoReadFlushTimer);
  autoReadFlushTimer = setTimeout(() => {
    flushAutoReadQueue(false);
  }, 800);
}

async function flushAutoReadQueue(useKeepalive = false) {
  if (autoReadFlushTimer) {
    clearTimeout(autoReadFlushTimer);
    autoReadFlushTimer = null;
  }
  if (pendingAutoReadIds.size === 0 || !getStoredToken()) return;

  const ids = Array.from(pendingAutoReadIds);
  pendingAutoReadIds.clear();

  try {
    const res = await api.post<BatchEmailActionResponse>(
      '/api/emails/batch-read',
      {
        ids,
        is_read: true,
        sync_remote: true,
        access_tokens: scheduler.getAccessTokensMap(),
      },
      useKeepalive ? { keepalive: true } : undefined
    );
    await applyAccountUpdatesFromResponse(res);
  } catch {
    // 静默忽略，本地已读状态已持久化
  }
}

async function handleSelectEmail(email: StoredEmail) {
  const needsBodyFetch = !email.body_loaded && !email.body_html && Boolean(getStoredToken());
  loadingEmailBody.value = needsBodyFetch;
  selectedEmail.value = email;

  if (!email.is_read) {
    await db.emails.update(email.id, { is_read: true });
    email.is_read = true;
    await recomputeLocalAccountUnread([email.account_email]);
    queueAutoRead(email.id);
    loadData();
  }

  // 按需懒加载邮件正文与原始报头（已缓存或本地已有 body_html 时 0 请求）
  if (needsBodyFetch) {
    const targetId = email.id;
    try {
      const res = await api.get<{ success: boolean; email: any }>(`/api/emails/${encodeURIComponent(targetId)}`);
      if (res.success && res.email) {
        const parsedHeaders = res.email.raw_headers
          ? (typeof res.email.raw_headers === 'string' ? JSON.parse(res.email.raw_headers) : res.email.raw_headers)
          : undefined;
        const bodyHtml = res.email.body_html || '';

        await db.emails.update(targetId, {
          body_html: bodyHtml,
          raw_headers: parsedHeaders,
          body_loaded: true,
          has_body: bodyHtml.length > 0,
        });

        await loadData();
        if (selectedEmail.value?.id === targetId) {
          const fresh = allEmails.value.find(e => e.id === targetId);
          if (fresh) selectedEmail.value = fresh;
        }
      }
    } catch (err) {
      console.warn('Lazy load email body failed:', err);
    } finally {
      if (selectedEmail.value?.id === targetId) {
        loadingEmailBody.value = false;
      }
    }
  } else {
    loadingEmailBody.value = false;
  }
}

async function handleToggleRead(email: StoredEmail) {
  const newRead = !email.is_read;
  await db.emails.update(email.id, { is_read: newRead });
  email.is_read = newRead;
  await recomputeLocalAccountUnread([email.account_email]);
  await loadData();

  if (getStoredToken()) {
    try {
      const res = await api.post<BatchEmailActionResponse>('/api/emails/batch-read', {
        ids: [email.id],
        is_read: newRead,
        sync_remote: true,
        access_tokens: scheduler.getAccessTokensMap(),
      });
      await applyAccountUpdatesFromResponse(res);
    } catch {
      // ignore
    }
  }
}

async function handleDeleteEmail(id: string) {
  const target = allEmails.value.find(e => e.id === id);
  await db.emails.delete(id);
  if (selectedEmail.value?.id === id) {
    selectedEmail.value = null;
  }
  if (target) {
    await advanceLocalWatermarkAndStats([target]);
  }
  await loadData();

  if (getStoredToken()) {
    showToast('本地已删除，正在同步删除远端 Outlook 邮件...', 15000);
    try {
      const res = await api.post<BatchEmailActionResponse>('/api/emails/batch-delete', {
        ids: [id],
        sync_remote: true,
        access_tokens: scheduler.getAccessTokensMap(),
      });
      await applyAccountUpdatesFromResponse(res);
      showToast(formatActionToast('删除', 1, res.remote_sync));
    } catch {
      showToast('邮件已在本地删除（远端同步稍后重试）');
    }
  } else {
    showToast('邮件已删除');
  }
}

// ==========================================
// 一键已读 / 一键删除 & 批量已读 / 批量删除
// ==========================================
function buildCurrentFilter(subFilter: 'all' | 'unread' | 'code', search: string): EmailFilterParams {
  const filter: EmailFilterParams = {
    folder: activeFolder.value === 'accounts' ? 'inbox' : activeFolder.value,
    sub_filter: subFilter,
  };
  if (selectedAccount.value) {
    filter.account_email = selectedAccount.value.email.toLowerCase();
  }
  if (search) {
    filter.search = search;
  }
  return filter;
}

function describeCurrentScope(subFilter: 'all' | 'unread' | 'code', search: string): string {
  const accPart = selectedAccount.value ? selectedAccount.value.email : '聚合收件箱(全部账号)';
  const folderMap: Record<string, string> = {
    inbox: '收件箱',
    code_radar: '验证码雷达',
    junk: '垃圾邮件',
  };
  const subMap: Record<string, string> = {
    all: '全部',
    unread: '未读',
    code: '验证码',
  };
  const parts = [accPart, folderMap[activeFolder.value] || '收件箱', subMap[subFilter]];
  if (search) parts.push(`关键词「${search}」`);
  return parts.join(' / ');
}

async function recomputeLocalAccountUnread(accountEmails: string[]) {
  const unique = Array.from(new Set(accountEmails.map(e => e.toLowerCase()).filter(Boolean)));
  if (unique.length === 0) return;
  const allAccs = await db.accounts.toArray();
  for (const email of unique) {
    const acc = allAccs.find(a => a.email.toLowerCase() === email);
    if (!acc) continue;
    const cnt = await db.emails.where('account_email').equals(email).and(e => !e.is_read).count();
    await db.accounts.update(acc.id, { unread_count: cnt });
  }
}

async function advanceLocalWatermarkAndStats(deletedEmails: StoredEmail[]) {
  if (deletedEmails.length === 0) return;
  const maxByAcc = new Map<string, string>();
  for (const m of deletedEmails) {
    const key = m.account_email.toLowerCase();
    const prev = maxByAcc.get(key);
    if (m.received_at && (!prev || m.received_at > prev)) {
      maxByAcc.set(key, m.received_at);
    }
  }
  const allAccs = await db.accounts.toArray();
  for (const [email, maxRec] of maxByAcc.entries()) {
    const acc = allAccs.find(a => a.email.toLowerCase() === email);
    if (!acc) continue;
    const cnt = await db.emails.where('account_email').equals(email).and(e => !e.is_read).count();
    const nextWatermark = !acc.last_email_received_at || maxRec > acc.last_email_received_at
      ? maxRec
      : acc.last_email_received_at;
    await db.accounts.update(acc.id, {
      unread_count: cnt,
      last_email_received_at: nextWatermark,
    });
  }
}

async function applyAccountUpdatesFromResponse(res?: BatchEmailActionResponse) {
  if (!res) return;
  if (res.remote_sync?.new_access_tokens) {
    for (const [accId, info] of Object.entries(res.remote_sync.new_access_tokens)) {
      scheduler.setAccessToken(accId, info.access_token, info.expires_in);
    }
  }
  if (Array.isArray(res.updated_accounts) && res.updated_accounts.length > 0) {
    for (const u of res.updated_accounts) {
      const patch: Partial<OutlookAccount> = {
        unread_count: u.unread_count,
      };
      if (u.last_email_received_at) patch.last_email_received_at = u.last_email_received_at;
      if (u.latest_code !== undefined) patch.latest_code = u.latest_code || undefined;
      if (u.latest_code_time !== undefined) patch.latest_code_time = u.latest_code_time || undefined;
      await db.accounts.update(u.id, patch);
    }
    await loadData();
    scheduler.broadcastDbChanged();
  }
}

/**
 * 若大批量远端同步触发 Worker 35-subrequest 软上限，自动分片续传剩余远端邮件
 */
async function executeBatchWithContinuation(
  endpoint: '/api/emails/batch-read' | '/api/emails/batch-delete',
  payload: Record<string, any>
): Promise<BatchEmailActionResponse> {
  const firstRes = await api.post<BatchEmailActionResponse>(endpoint, {
    ...payload,
    sync_remote: true,
    access_tokens: scheduler.getAccessTokensMap(),
  });
  await applyAccountUpdatesFromResponse(firstRes);

  const remote = firstRes.remote_sync;
  if (!remote || !Array.isArray(remote.pending_items) || remote.pending_items.length === 0) {
    if (remote && remote.attempted > 0) {
      updateBatchProgress({
        processed: remote.attempted,
        total: remote.attempted,
        stage: `远端同步完成 (${remote.succeeded}/${remote.attempted} 封)`,
      });
    }
    return firstRes;
  }

  let pendingItems = [...remote.pending_items];
  const merged: RemoteSyncSummary = {
    attempted: remote.attempted,
    succeeded: remote.succeeded,
    failed: remote.failed,
    skipped: remote.skipped || 0,
    permission_denied_accounts: [...(remote.permission_denied_accounts || [])],
    rate_limited_accounts: [...(remote.rate_limited_accounts || [])],
    pending_ids: [],
    pending_items: [],
  };

  let guardLoops = 0;
  while (pendingItems.length > 0 && guardLoops < 20) {
    guardLoops++;
    const doneSoFar = Math.max(0, merged.attempted - pendingItems.length);
    updateBatchProgress({
      processed: doneSoFar,
      total: merged.attempted,
      round: guardLoops + 1,
      stage: `正在分批同步远端 Outlook（第 ${guardLoops + 1} 批，剩余 ${pendingItems.length} 封）...`,
    });

    const nextRes = await api.post<BatchEmailActionResponse>(endpoint, {
      ...payload,
      ids: undefined,
      filter: undefined,
      remote_only: true,
      pending_items: pendingItems,
      sync_remote: true,
      access_tokens: scheduler.getAccessTokensMap(),
    });
    await applyAccountUpdatesFromResponse(nextRes);

    const nr = nextRes.remote_sync;
    if (!nr) break;

    merged.succeeded += nr.succeeded;
    merged.failed += nr.failed;
    merged.skipped = (merged.skipped || 0) + (nr.skipped || 0);
    merged.permission_denied_accounts = Array.from(
      new Set([...merged.permission_denied_accounts, ...(nr.permission_denied_accounts || [])])
    );
    merged.rate_limited_accounts = Array.from(
      new Set([...merged.rate_limited_accounts, ...(nr.rate_limited_accounts || [])])
    );

    const nextPending = nr.pending_items || [];
    if (nextPending.length >= pendingItems.length) {
      merged.pending_items = nextPending;
      merged.pending_ids = nr.pending_ids || [];
      break;
    }
    pendingItems = nextPending;
  }

  updateBatchProgress({
    processed: merged.attempted - pendingItems.length,
    total: merged.attempted,
    stage: `远端同步完成 (${merged.succeeded}/${merged.attempted} 封)`,
  });

  return {
    ...firstRes,
    remote_sync: merged,
  };
}

function formatActionToast(actionLabel: string, localCount: number, remote?: RemoteSyncSummary): string {
  if (!remote || remote.attempted === 0) {
    return `已${actionLabel} ${localCount} 封邮件`;
  }
  const details: string[] = [`远端同步 ${remote.succeeded}/${remote.attempted}`];
  if (remote.permission_denied_accounts?.length > 0) {
    details.push(`${remote.permission_denied_accounts.length} 个账号缺少 Mail.ReadWrite 权限`);
  }
  if (remote.rate_limited_accounts?.length > 0) {
    details.push(`${remote.rate_limited_accounts.length} 个账号触发 429 限流`);
  }
  return `已${actionLabel} ${localCount} 封邮件（${details.join('，')}）`;
}

async function handleBatchRead(payload: { ids: string[]; isRead: boolean }) {
  if (payload.ids.length === 0 || isBatchBusy.value) return;
  isBatchBusy.value = true;
  const label = payload.isRead ? '标为已读' : '标为未读';
  startBatchProgress(
    payload.isRead ? 'read' : 'unread',
    `正在批量${label} (${payload.ids.length} 封)`,
    payload.ids.length,
    '正在更新本地状态...'
  );

  try {
    const affectedEmails: string[] = [];
    const targets = await db.emails.bulkGet(payload.ids);
    const updatedRows: StoredEmail[] = [];
    for (const row of targets) {
      if (row) {
        affectedEmails.push(row.account_email);
        updatedRows.push({ ...row, is_read: payload.isRead });
      }
    }
    if (updatedRows.length > 0) {
      await db.emails.bulkPut(updatedRows);
      await recomputeLocalAccountUnread(affectedEmails);
      await loadData();
      scheduler.broadcastDbChanged();
    }

    if (getStoredToken()) {
      updateBatchProgress({ stage: '本地已更新，正在同步云端与 Outlook 远端...' });
      const res = await executeBatchWithContinuation('/api/emails/batch-read', {
        ids: payload.ids,
        is_read: payload.isRead,
      });
      showToast(formatActionToast(label, res.affected_count || updatedRows.length, res.remote_sync), 4000);
    } else {
      showToast(`已${label} ${updatedRows.length} 封邮件`);
    }
  } catch (err: any) {
    showToast(`批量${label}远端同步异常: ${err?.message || err}`, 4000);
  } finally {
    stopBatchProgress();
    isBatchBusy.value = false;
  }
}

async function handleMarkAllRead(payload: { subFilter: 'all' | 'unread' | 'code'; search: string; targetIds: string[]; count: number }) {
  if (payload.count === 0 || isBatchBusy.value) return;
  isBatchBusy.value = true;
  startBatchProgress(
    'read',
    `正在一键已读 (${payload.count} 封)`,
    payload.count,
    '正在更新本地未读状态...'
  );

  try {
    const targets = await db.emails.bulkGet(payload.targetIds);
    const affectedEmails: string[] = [];
    const updatedRows: StoredEmail[] = [];
    for (const row of targets) {
      if (row && !row.is_read) {
        affectedEmails.push(row.account_email);
        updatedRows.push({ ...row, is_read: true });
      }
    }
    if (updatedRows.length > 0) {
      await db.emails.bulkPut(updatedRows);
      await recomputeLocalAccountUnread(affectedEmails);
      await loadData();
      scheduler.broadcastDbChanged();
    }

    if (getStoredToken()) {
      updateBatchProgress({ stage: '本地已标为已读，正在批量同步远端 Outlook...' });
      const filter = buildCurrentFilter(payload.subFilter, payload.search);
      const res = await executeBatchWithContinuation('/api/emails/batch-read', {
        filter,
        is_read: true,
      });
      showToast(formatActionToast('一键已读', Math.max(res.affected_count, updatedRows.length), res.remote_sync), 4000);
    } else {
      showToast(`已一键标为已读 ${updatedRows.length} 封邮件`);
    }
  } catch (err: any) {
    showToast(`一键已读远端同步异常: ${err?.message || err}`, 4000);
  } finally {
    stopBatchProgress();
    isBatchBusy.value = false;
  }
}

async function handleBatchDelete(payload: { ids: string[]; onConfirmed?: () => void }) {
  if (payload.ids.length === 0 || isBatchBusy.value) return;
  if (!confirm(`确定要删除选中的 ${payload.ids.length} 封邮件吗？\n将同时尝试从远端 Outlook 邮箱删除，操作不可撤销。`)) {
    return;
  }
  payload.onConfirmed?.();

  isBatchBusy.value = true;
  startBatchProgress(
    'delete',
    `正在批量删除 (${payload.ids.length} 封)`,
    payload.ids.length,
    '正在清理本地缓存...'
  );
  try {
    const rows = (await db.emails.bulkGet(payload.ids)).filter(Boolean) as StoredEmail[];
    await db.emails.bulkDelete(payload.ids);
    if (selectedEmail.value && payload.ids.includes(selectedEmail.value.id)) {
      selectedEmail.value = null;
    }
    await advanceLocalWatermarkAndStats(rows);
    await loadData();
    scheduler.broadcastDbChanged();

    if (getStoredToken()) {
      updateBatchProgress({ stage: '本地已移除，正在同步删除云端与 Outlook 远端邮件...' });
      const res = await executeBatchWithContinuation('/api/emails/batch-delete', {
        ids: payload.ids,
      });
      showToast(formatActionToast('删除', Math.max(res.affected_count, rows.length), res.remote_sync), 4500);
    } else {
      showToast(`已删除 ${rows.length} 封邮件`);
    }
  } catch (err: any) {
    showToast(`批量删除远端同步异常: ${err?.message || err}`, 4500);
  } finally {
    stopBatchProgress();
    isBatchBusy.value = false;
  }
}

async function handleDeleteAll(payload: { subFilter: 'all' | 'unread' | 'code'; search: string; targetIds: string[]; count: number }) {
  if (payload.count === 0 || isBatchBusy.value) return;
  const scopeDesc = describeCurrentScope(payload.subFilter, payload.search);
  if (!confirm(`确定要一键删除【${scopeDesc}】中的全部 ${payload.count} 封邮件吗？\n将同步删除本地缓存、云端记录及远端 Outlook 邮箱邮件，操作不可恢复！`)) {
    return;
  }

  isBatchBusy.value = true;
  startBatchProgress(
    'delete',
    `正在一键删除 (${payload.count} 封)`,
    payload.count,
    '正在清理本地缓存...'
  );
  try {
    const rows = (await db.emails.bulkGet(payload.targetIds)).filter(Boolean) as StoredEmail[];
    await db.emails.bulkDelete(payload.targetIds);
    if (selectedEmail.value && payload.targetIds.includes(selectedEmail.value.id)) {
      selectedEmail.value = null;
    }
    await advanceLocalWatermarkAndStats(rows);
    await loadData();
    scheduler.broadcastDbChanged();

    if (getStoredToken()) {
      updateBatchProgress({ stage: '本地已清理，正在批量删除云端与 Outlook 远端邮件...' });
      const filter = buildCurrentFilter(payload.subFilter, payload.search);
      const res = await executeBatchWithContinuation('/api/emails/batch-delete', {
        filter,
      });
      showToast(formatActionToast('一键删除', Math.max(res.affected_count, rows.length), res.remote_sync), 4500);
    } else {
      showToast(`已一键删除 ${rows.length} 封邮件`);
    }
  } catch (err: any) {
    showToast(`一键删除远端同步异常: ${err?.message || err}`, 4500);
  } finally {
    stopBatchProgress();
    isBatchBusy.value = false;
  }
}

function handleSetConcurrency(val: number) {
  concurrency.value = val;
  scheduler.setConcurrency(val);
}

function handleSetPollInterval(val: number) {
  const sec = Math.max(10, Math.min(3600, val || 180));
  pollInterval.value = sec;
  localStorage.setItem('pollInterval', String(sec));
  scheduler.setPollInterval(sec);
  if (isPolling.value) {
    scheduler.startAutoPolling(sec);
  }
  showToast(`已设置自动拉取周期为 ${sec} 秒`);
}

function handleTogglePolling() {
  if (isPolling.value) {
    scheduler.stopAutoPolling();
    isPolling.value = false;
    showToast('已暂停自动轮询');
  } else {
    scheduler.startAutoPolling(pollInterval.value);
    isPolling.value = true;
    showToast(`已启动 SSE 智能批处理轮询 (每 ${pollInterval.value} 秒)`);
  }
}

async function handleCheckAll() {
  showToast('开始 SSE 流式分批体检与增量拉取...');
  await scheduler.checkAll();
}

async function handleRetryPending() {
  const count = await scheduler.retryPendingAndFailed();
  if (count === 0) {
    showToast('当前没有待定或限流账号需要补刷');
  } else {
    showToast(`正在小批补刷 ${count} 个待定/失败账号...`);
  }
}

async function handleCheckOne(id: string) {
  showToast(`正在同步: ${id}`);
  await scheduler.checkAccount(id);
}

async function handleCheckSelected(ids: string[]) {
  const count = await scheduler.checkAccounts(ids);
  showToast(count > 0 ? `已开始测试 ${count} 个选中账号` : '所选账号已在队列中或不存在');
}

async function handleRefreshCurrent() {
  if (selectedAccount.value) {
    isAccountRefreshing.value = true;
    await scheduler.checkAccount(selectedAccount.value.id);
    setTimeout(() => (isAccountRefreshing.value = false), 800);
  } else {
    await handleCheckAll();
  }
}

async function handleDeleteAccount(id: string) {
  if (!confirm(`确定要彻底删除账号 ${id} 吗？`)) return;
  const acc = accounts.value.find(a => a.id === id);
  await db.accounts.delete(id);
  const emailKey = (acc?.email || id).toLowerCase();
  await db.emails.where('account_email').equals(emailKey).delete();
  if (getStoredToken()) {
    api.delete(`/api/accounts/${encodeURIComponent(id)}`).catch(() => {});
  }
  if (selectedAccount.value?.id === id) {
    selectedAccount.value = null;
  }
  showToast('账号及数据已彻底删除');
  loadData();
}

async function handleDeleteSelectedAccounts(ids: string[]) {
  const uniqueIds = Array.from(new Set(ids));
  const targets = accounts.value.filter(account => uniqueIds.includes(account.id));
  if (targets.length === 0) return;
  if (!confirm(`确定彻底删除选中的 ${targets.length} 个账号及其本地邮件数据吗？此操作不可恢复。`)) return;

  try {
    if (getStoredToken()) {
      const result = await api.post<{ success: boolean; deleted_count: number }>('/api/accounts/batch-delete', {
        account_ids: targets.map(account => account.id),
      });
      if (!result.success) throw new Error('服务端未能删除所选账号');
    }

    await db.transaction('rw', db.accounts, db.emails, async () => {
      await db.accounts.bulkDelete(targets.map(account => account.id));
      const emailAddresses = Array.from(new Set(targets.map(account => account.email.toLowerCase())));
      if (emailAddresses.length > 0) {
        await db.emails.where('account_email').anyOf(emailAddresses).delete();
      }
    });

    if (selectedAccount.value && uniqueIds.includes(selectedAccount.value.id)) {
      selectedAccount.value = null;
    }
    showToast(`已删除 ${targets.length} 个账号及其邮件缓存`);
    await loadData();
  } catch (error: any) {
    showToast(`批量删除失败: ${error?.message || error}`);
  }
}

async function handlePurgeDead() {
  const deadAccounts = accounts.value.filter(a => a.status === 'dead');
  if (deadAccounts.length === 0) {
    showToast('当前没有失效死号');
    return;
  }

  if (!confirm(`确认要清理全部 ${deadAccounts.length} 个失效死号吗？操作不可恢复。`)) return;

  for (const acc of deadAccounts) {
    await db.accounts.delete(acc.id);
    await db.emails.where('account_email').equals(acc.email.toLowerCase()).delete();
  }
  if (getStoredToken()) {
    api.post('/api/accounts/purge-dead').catch(() => {});
  }

  showToast(`已成功清理 ${deadAccounts.length} 个失效账号`);
  loadData();
}

async function handleImported(count: number) {
  // ImportModal 已直接将服务端权威账号写入本地 IndexedDB，免去导入后多余的全量重拉
  showToast(`成功导入并持久化 ${count} 个账号凭证！`);
  await loadData();
  scheduler.broadcastDbChanged();
}

let unsubscribeScheduler: (() => void) | null = null;
const onPageHide = () => {
  flushAutoReadQueue(true);
};
const onUnauthorized = () => {
  currentUser.value = null;
  showAuthModal.value = true;
};

onMounted(async () => {
  const savedTheme = localStorage.getItem('theme');
  if (savedTheme === 'dark' || (!savedTheme && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
    isDark.value = true;
    document.documentElement.classList.add('dark');
  }

  const savedInterval = localStorage.getItem('pollInterval');
  if (savedInterval) {
    const val = Number(savedInterval);
    if (!isNaN(val) && val >= 10) {
      pollInterval.value = val;
      scheduler.setPollInterval(val);
    }
  } else {
    scheduler.setPollInterval(180);
  }

  // 1 次 /api/bootstrap 完成登录态校验 + 账号与轻量邮件同步
  const token = getStoredToken();
  if (token) {
    const ok = await bootstrapFromRemote();
    if (!ok) {
      setStoredToken(null);
      showAuthModal.value = true;
    }
  } else {
    showAuthModal.value = true;
  }

  await loadData();

  unsubscribeScheduler = scheduler.subscribe(() => {
    runningJobs.value = scheduler.getRunningCount();
    isPolling.value = scheduler.isAutoPolling();
    syncProgress.value = scheduler.getProgress();
    loadData();
  });

  window.addEventListener('auth:unauthorized', onUnauthorized);
  window.addEventListener('pagehide', onPageHide);
});

onUnmounted(() => {
  if (unsubscribeScheduler) unsubscribeScheduler();
  window.removeEventListener('auth:unauthorized', onUnauthorized);
  window.removeEventListener('pagehide', onPageHide);
  stopBatchProgress();
  flushAutoReadQueue(true);
});
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
