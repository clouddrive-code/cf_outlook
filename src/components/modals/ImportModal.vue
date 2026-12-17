<template>
  <div v-if="show" class="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-sm">
    <div class="w-full max-w-2xl bg-white dark:bg-zinc-900 rounded-xl shadow-2xl border border-zinc-200 dark:border-zinc-800 flex flex-col max-h-[92dvh] overflow-hidden">
      <!-- 模态框头部 -->
      <div class="px-4 sm:px-6 py-3.5 sm:py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between shrink-0">
        <div>
          <h3 class="text-base font-bold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
            <span>📥</span> 批量导入账号凭证
          </h3>
          <p class="text-xs text-zinc-500 mt-0.5">支持粘贴多格式文本批量导入</p>
        </div>
        <button
          @click="$emit('close')"
          class="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 text-lg p-1"
        >
          ✕
        </button>
      </div>

      <!-- 内容主体 -->
      <div class="p-4 sm:p-6 overflow-y-auto space-y-4 text-xs">
        <!-- 文本输入区 -->
        <div>
          <div class="flex items-center justify-between mb-1.5">
            <label class="font-semibold text-zinc-700 dark:text-zinc-300">
              粘贴凭证文本（支持多行输入）：
            </label>
            <span class="text-zinc-400 font-mono">已解析 {{ parsedAccounts.length }} 个账号</span>
          </div>
          <textarea
            v-model="rawText"
            rows="7"
            placeholder="支持以下任意格式，每行一个账号：
email----refresh_token
email----password----refresh_token
email----password----client_id----refresh_token
或直接粘贴 JSON / JSONL / CSV 文本"
            class="w-full p-3 font-mono text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-blue-500 transition"
          ></textarea>
        </div>

        <!-- 选项配置网格 -->
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 p-3.5 bg-zinc-50 dark:bg-zinc-950/60 rounded-lg border border-zinc-200/80 dark:border-zinc-800">
          <!-- 重复处理策略 -->
          <div>
            <label class="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">重复邮箱处理策略：</label>
            <select
              v-model="dedupStrategy"
              class="w-full p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-md text-zinc-800 dark:text-zinc-200 focus:outline-none"
            >
              <option value="overwrite">覆盖已存在账号 (推荐)</option>
              <option value="skip">跳过已存在账号</option>
              <option value="merge_tags">更新凭证并合并标签</option>
            </select>
          </div>

          <!-- 默认 Client ID 设定 -->
          <div>
            <label class="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">默认绑定 Client ID：</label>
            <input
              v-model="selectedClientId"
              type="text"
              placeholder="留空使用 Cloudflare OUTLOOK_CLIENT_ID"
              class="w-full p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-md text-zinc-800 dark:text-zinc-200 focus:outline-none"
            />
          </div>

          <!-- 分组标签 -->
          <div class="sm:col-span-2">
            <label class="block font-medium text-zinc-700 dark:text-zinc-300 mb-1">可选分类标签（逗号分隔）：</label>
            <input
              v-model="tagsInput"
              type="text"
              placeholder="例如: openai, 批次01, 2026Q1"
              class="w-full p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-md text-zinc-800 dark:text-zinc-200 focus:outline-none"
            />
          </div>
        </div>

        <!-- 实时解析预览表格 -->
        <div v-if="parsedAccounts.length > 0" class="space-y-1.5">
          <div class="font-medium text-zinc-700 dark:text-zinc-300 flex items-center justify-between">
            <span>解析预览 (前 5 条)：</span>
            <span class="text-emerald-600 dark:text-emerald-400">格式有效</span>
          </div>
          <div class="border border-zinc-200 dark:border-zinc-800 rounded-lg overflow-auto max-h-36 font-mono text-[11px]">
            <table class="w-full min-w-[420px] text-left divide-y divide-zinc-200 dark:divide-zinc-800">
              <thead class="bg-zinc-100 dark:bg-zinc-800/80 text-zinc-500">
                <tr>
                  <th class="p-2">#</th>
                  <th class="p-2">邮箱账号</th>
                  <th class="p-2">密码</th>
                  <th class="p-2">Refresh Token 预览</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-zinc-100 dark:divide-zinc-800/60 bg-white dark:bg-zinc-900">
                <tr v-for="(item, idx) in parsedAccounts.slice(0, 5)" :key="idx">
                  <td class="p-2 text-zinc-400">{{ idx + 1 }}</td>
                  <td class="p-2 font-semibold text-zinc-800 dark:text-zinc-200">{{ item.email }}</td>
                  <td class="p-2 text-zinc-400">{{ item.password ? '••••••' : '(无)' }}</td>
                  <td class="p-2 text-zinc-500 truncate max-w-xs">{{ item.refresh_token.slice(0, 18) }}...</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- 分批导入进度条展示 -->
        <div v-if="isImporting" class="p-4 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 rounded-lg space-y-2">
          <div class="flex items-center justify-between text-xs font-medium text-blue-700 dark:text-blue-300">
            <span>{{ importStatusText }}</span>
            <span class="font-mono font-bold">{{ importProgress }}%</span>
          </div>
          <div class="w-full h-2 bg-blue-200/60 dark:bg-blue-900/60 rounded-full overflow-hidden">
            <div
              class="h-full bg-blue-600 rounded-full transition-all duration-200 ease-out"
              :style="{ width: `${importProgress}%` }"
            ></div>
          </div>
        </div>
      </div>

      <!-- 模态框底部按钮 -->
      <div class="px-4 sm:px-6 py-3.5 sm:py-4 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/50 flex items-center justify-end space-x-2.5 sm:space-x-3 shrink-0">
        <button
          @click="$emit('close')"
          :disabled="isImporting"
          class="px-4 py-2 border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg text-xs font-medium transition disabled:opacity-50"
        >
          取消
        </button>
        <button
          @click="submitImport"
          :disabled="parsedAccounts.length === 0 || isImporting"
          class="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold shadow-sm transition disabled:opacity-50 flex items-center space-x-2"
        >
          <span v-if="isImporting" class="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin"></span>
          <span>{{ isImporting ? '分批导入中...' : `确认导入 (${parsedAccounts.length} 个账号)` }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { db, type OutlookAccount } from '../../db';
import { getStoredToken, api } from '../../services/apiClient';

const props = defineProps<{ show: boolean }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'imported', count: number): void;
}>();

const rawText = ref('');
const dedupStrategy = ref<'overwrite' | 'skip' | 'merge_tags'>('overwrite');
const selectedClientId = ref('');
const tagsInput = ref('');
const isImporting = ref(false);
const importProgress = ref(0);
const importStatusText = ref('');

interface ParsedItem {
  email: string;
  password?: string;
  client_id?: string;
  refresh_token: string;
}

const parsedAccounts = computed<ParsedItem[]>(() => {
  const text = rawText.value.trim();
  if (!text) return [];

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const result: ParsedItem[] = [];

  // 尝试判断是否为整个 JSON 数组
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const email = item.email || item.account || item.mail;
          const rt = item.refresh_token || item.rt || item.refreshToken;
          if (email && rt) {
            result.push({
              email: String(email).trim().toLowerCase(),
              password: item.password ? String(item.password).trim() : undefined,
              client_id: item.client_id || selectedClientId.value,
              refresh_token: String(rt).trim(),
            });
          }
        }
        if (result.length > 0) return result;
      }
    } catch {
      // 不是普通 JSON，继续往下按行解析
    }
  }

  for (const line of lines) {
    // 1. JSON Lines (JSONL)
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line);
        const email = obj.email || obj.account || obj.mail;
        const rt = obj.refresh_token || obj.rt || obj.refreshToken;
        if (email && rt) {
          result.push({
            email: String(email).trim().toLowerCase(),
            password: obj.password ? String(obj.password).trim() : undefined,
            client_id: obj.client_id || selectedClientId.value,
            refresh_token: String(rt).trim(),
          });
          continue;
        }
      } catch {
        // 继续按分隔符解析
      }
    }

    // 2. 分隔符解析（支持 ----, ---, :, ,, \t, |）
    let parts: string[] = [];
    if (line.includes('----')) {
      parts = line.split('----');
    } else if (line.includes('---')) {
      parts = line.split('---');
    } else if (line.includes('|')) {
      parts = line.split('|');
    } else if (line.includes('\t')) {
      parts = line.split('\t');
    } else if (line.includes(',')) {
      parts = line.split(',');
    } else if (line.includes(':') && line.indexOf('@') < line.indexOf(':')) {
      parts = line.split(':');
    }

    parts = parts.map(p => p.trim());

    if (parts.length >= 2) {
      // 邮箱通常包含 @
      const emailCandidate = parts[0];
      if (emailCandidate.includes('@')) {
        let email = emailCandidate.toLowerCase();
        let password: string | undefined = undefined;
        let clientId: string | undefined = selectedClientId.value;
        let rt = '';

        if (parts.length === 2) {
          // email----rt
          rt = parts[1];
        } else if (parts.length === 3) {
          // email----pwd----rt
          password = parts[1];
          rt = parts[2];
        } else if (parts.length >= 4) {
          // email----pwd----client_id----rt
          password = parts[1];
          clientId = parts[2] || selectedClientId.value;
          rt = parts[3];
        }

        if (rt.length > 10) {
          result.push({
            email,
            password,
            client_id: clientId,
            refresh_token: rt,
          });
        }
      }
    }
  }

  return result;
});

async function submitImport() {
  const items = parsedAccounts.value;
  if (items.length === 0 || isImporting.value) return;

  const extraTags = tagsInput.value
    .split(/[,，]/)
    .map(t => t.trim())
    .filter(Boolean);

  isImporting.value = true;
  importProgress.value = 0;
  importStatusText.value = '准备导入...';

  let importedCount = 0;
  const now = Date.now();
  const CHUNK_SIZE = 200; // 单批 200 条提交减少 4 倍 Worker 请求，后端 D1 内部自动按 50 条安全分块 batch
  const total = items.length;
  const hasToken = Boolean(getStoredToken());

  try {
    for (let i = 0; i < total; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);

      if (hasToken) {
        // 已登录模式：根据去重策略过滤后提交远端，并用服务端返回的权威账号记录直接回写本地（省去导入后二次全量 sync）
        const existingAll = await db.accounts.toArray();
        const existingByEmail = new Map<string, OutlookAccount>();
        for (const ex of existingAll) {
          existingByEmail.set(ex.email.toLowerCase(), ex);
        }

        const payloadAccounts: Array<{
          email: string;
          password?: string;
          refresh_token: string;
          client_id?: string;
          tags: string[];
        }> = [];

        for (const item of chunk) {
          const existing = existingByEmail.get(item.email.toLowerCase());
          if (existing && dedupStrategy.value === 'skip') {
            continue;
          }
          const mergedTags = existing
            ? (dedupStrategy.value === 'merge_tags'
              ? Array.from(new Set([...(existing.tags || []), ...extraTags]))
              : (extraTags.length ? extraTags : existing.tags))
            : extraTags;

          payloadAccounts.push({
            email: item.email,
            password: item.password || existing?.password,
            refresh_token: item.refresh_token,
            client_id: item.client_id || existing?.client_id || selectedClientId.value,
            tags: mergedTags,
          });
        }

        if (payloadAccounts.length > 0) {
          const res = await api.post('/api/accounts/import', { accounts: payloadAccounts });
          const returnedAccounts: any[] = Array.isArray(res.accounts) ? res.accounts : [];
          if (returnedAccounts.length > 0) {
            const toPut: OutlookAccount[] = returnedAccounts.map((acc: any) => {
              const prev = existingByEmail.get(String(acc.email || '').toLowerCase());
              return {
                id: acc.id,
                email: acc.email,
                password: acc.password ?? prev?.password,
                refresh_token: acc.refresh_token,
                client_id: acc.client_id ?? prev?.client_id,
                status: (acc.status || 'idle') as OutlookAccount['status'],
                dead_reason: undefined,
                rate_limit_until: undefined,
                last_checked_at: prev?.last_checked_at,
                last_email_received_at: prev?.last_email_received_at,
                unread_count: prev?.unread_count || 0,
                latest_code: prev?.latest_code,
                latest_code_time: prev?.latest_code_time,
                tags: acc.tags ? (typeof acc.tags === 'string' ? JSON.parse(acc.tags) : acc.tags) : [],
                created_at: acc.created_at || now,
              };
            });
            await db.accounts.bulkPut(toPut);
            importedCount += toPut.length;
          } else {
            importedCount += Number(res.count || payloadAccounts.length);
          }
        }
      } else {
        // 未登录离线模式：直接写入本地 IndexedDB
        for (const item of chunk) {
          const existing = await db.accounts.get(item.email);

          if (existing) {
            if (dedupStrategy.value === 'skip') {
              continue;
            }

            const mergedTags = Array.from(new Set([...(existing.tags || []), ...extraTags]));
            const updateData: Partial<OutlookAccount> = {
              refresh_token: item.refresh_token,
              client_id: item.client_id || existing.client_id,
              status: 'idle',
              dead_reason: undefined,
              tags: dedupStrategy.value === 'merge_tags' ? mergedTags : (extraTags.length ? extraTags : existing.tags),
            };

            if (item.password) {
              updateData.password = item.password;
            }

            await db.accounts.update(existing.id, updateData);
            importedCount++;
          } else {
            const newAccount: OutlookAccount = {
              id: item.email,
              email: item.email,
              password: item.password,
              refresh_token: item.refresh_token,
              client_id: item.client_id || selectedClientId.value,
              status: 'idle',
              tags: extraTags,
              created_at: now,
            };

            await db.accounts.add(newAccount);
            importedCount++;
          }
        }
      }

      const processed = Math.min(total, i + chunk.length);
      importProgress.value = Math.round((processed / total) * 100);
      importStatusText.value = `正在分批导入: ${processed} / ${total}`;
    }

    rawText.value = '';
    tagsInput.value = '';
    emit('imported', importedCount);
    emit('close');
  } catch (err: any) {
    alert(`导入过程中发生错误: ${err?.message || err}`);
  } finally {
    isImporting.value = false;
  }
}
</script>
