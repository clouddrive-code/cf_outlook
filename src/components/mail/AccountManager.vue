<template>
  <div class="flex flex-col h-full bg-white dark:bg-zinc-950">
    <!-- 头部工具栏 -->
    <div class="p-3 sm:p-4 border-b border-zinc-200 dark:border-zinc-800 flex flex-col lg:flex-row lg:flex-wrap lg:items-center lg:justify-between gap-2.5 sm:gap-3 shrink-0">
      <div>
        <h2 class="text-sm sm:text-base font-bold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
          <span>👥</span> 账号管理
        </h2>
        <p class="text-[11px] sm:text-xs text-zinc-500 mt-0.5">
          共 {{ accounts.length }} 个账号 · 默认按最新导入时间排序
        </p>
      </div>

      <div class="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2">
        <!-- 一键补刷待定 / 失败 / 限流账号 -->
        <button
          @click="$emit('retry-pending')"
          :disabled="retryableCount === 0 || (runningJobs || 0) > 0"
          class="sm:min-w-[168px] justify-center px-2.5 py-1.5 text-xs bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-900/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/80 rounded-lg transition disabled:opacity-40 flex items-center gap-1.5 shrink-0 font-medium tabular-nums truncate"
          title="仅补刷待定、临时报错和限流的账号（跳过已正常与已失效账号）"
          data-testid="retry-pending-manager-btn"
        >
          <span class="shrink-0">🔄</span>
          <span class="truncate">{{ (runningJobs || 0) > 0 ? `同步中 (${runningJobs})...` : `补刷待定/失败 (${retryableCount})` }}</span>
        </button>

        <!-- 批量复制当前筛选出的邮箱 -->
        <button
          @click="copyAllFilteredEmails"
          :disabled="filteredList.length === 0"
          class="sm:min-w-[126px] justify-center px-2.5 py-1.5 text-xs bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-700 rounded-lg transition disabled:opacity-50 flex items-center gap-1.5 shrink-0 tabular-nums truncate"
          title="一键复制当前筛选出的所有邮箱账号（换行分隔）"
        >
          <span class="shrink-0">📋</span>
          <span class="truncate">{{ batchCopied ? '已复制全部 ✔' : `复制邮箱 (${filteredList.length})` }}</span>
        </button>

        <input
          v-model="search"
          type="text"
          placeholder="搜索邮箱或标签..."
          class="col-span-2 sm:col-span-1 px-3 py-1.5 text-xs bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-1 focus:ring-blue-500 w-full sm:w-44"
        />

        <!-- 排序方式选择 (默认：按导入时间最新优先) -->
        <select
          v-model="sortBy"
          class="px-2.5 py-1.5 text-xs bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg text-zinc-800 dark:text-zinc-200 focus:outline-none w-full sm:w-auto min-w-0"
        >
          <option value="created_desc">按导入时间 (最新优先)</option>
          <option value="created_asc">按导入时间 (最早优先)</option>
          <option value="last_checked_desc">按最后同步时间</option>
          <option value="email_asc">按邮箱 (A-Z)</option>
          <option value="unread_desc">按未读数 (多到少)</option>
        </select>

        <!-- 状态过滤 -->
        <select
          v-model="statusFilter"
          class="px-2.5 py-1.5 text-xs bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg text-zinc-800 dark:text-zinc-200 focus:outline-none w-full sm:w-auto min-w-0"
        >
          <option value="all">全部状态</option>
          <option value="active">正常</option>
          <option value="idle">待定 / 失败</option>
          <option value="rate_limited">限流 (429)</option>
          <option value="dead">已失效</option>
        </select>
      </div>
    </div>

    <div
      v-if="filteredList.length > 0"
      class="px-3 sm:px-4 py-2 border-b border-zinc-200 dark:border-zinc-800 bg-blue-50/60 dark:bg-blue-950/20 flex flex-wrap items-center gap-2 shrink-0"
      data-testid="account-bulk-toolbar"
    >
      <span class="text-xs text-zinc-600 dark:text-zinc-300">
        已选 {{ selectedAccounts.length }} 个
      </span>
      <button
        type="button"
        @click="toggleFilteredSelection"
        class="px-2.5 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
      >
        {{ allFilteredSelected ? '取消选择筛选结果' : `选择筛选结果 (${filteredList.length})` }}
      </button>
      <button
        type="button"
        @click="clearSelection"
        :disabled="selectedAccounts.length === 0"
        class="px-2.5 py-1 text-xs rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
      >
        清空选择
      </button>
      <span class="flex-1"></span>
      <button
        type="button"
        @click="emitCheckSelected"
        :disabled="selectedAccounts.length === 0"
        class="px-2.5 py-1 text-xs rounded bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-40"
        data-testid="check-selected-accounts"
      >
        测试选中 ({{ selectedAccounts.length }})
      </button>
      <button
        type="button"
        @click="emitDeleteSelected"
        :disabled="selectedAccounts.length === 0 || (runningJobs || 0) > 0"
        :title="(runningJobs || 0) > 0 ? '同步任务运行期间暂不能批量删除' : '删除所选账号及本地邮件'"
        class="px-2.5 py-1 text-xs rounded bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-40"
        data-testid="delete-selected-accounts"
      >
        删除选中 ({{ selectedAccounts.length }})
      </button>
    </div>

    <!-- 列表数据区：手机端卡片视图（md:hidden）+ 桌面端固定列宽表格（hidden md:table） -->
    <div class="flex-1 min-h-0 overflow-auto [scrollbar-gutter:stable]">
      <!-- 手机端账号卡片列表 -->
      <div class="md:hidden divide-y divide-zinc-100 dark:divide-zinc-800/70" data-testid="mobile-account-cards">
        <div
          v-for="acc in paginatedList"
          :key="`mob-${acc.id}`"
          class="p-3 space-y-2 bg-white dark:bg-zinc-950"
        >
          <!-- 第 1 行：状态徽标 + 未读数 + 最后同步时间 -->
          <div class="flex items-center justify-between gap-2">
            <label class="inline-flex items-center gap-1 text-[10px] text-zinc-500 shrink-0">
              <input
                type="checkbox"
                :checked="selectedIds.has(acc.id)"
                @change="toggleAccountSelection(acc.id)"
                :aria-label="`选择 ${acc.email}`"
              />
              选择
            </label>
            <div class="flex items-center gap-1.5 min-w-0">
              <span
                class="inline-flex items-center justify-center gap-1 w-[82px] h-[22px] px-1.5 rounded-full text-[11px] font-medium border shrink-0"
                :class="getStatusBadgeClass(acc.status)"
              >
                <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="getStatusDotColor(acc.status)"></span>
                <span class="truncate">{{ getStatusText(acc.status) }}</span>
              </span>
              <span
                v-if="acc.unread_count"
                class="text-[10px] leading-none px-1.5 py-0.5 bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 rounded-full font-bold font-mono tabular-nums shrink-0"
              >
                {{ acc.unread_count }} 未读
              </span>
            </div>
            <span class="text-[11px] text-zinc-400 font-mono tabular-nums shrink-0">
              {{ formatTime(acc.last_checked_at) }}
            </span>
          </div>

          <!-- 第 2 行：完整邮箱账号 + 失效原因 -->
          <div class="min-w-0">
            <div class="font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100 break-all select-all">
              {{ acc.email }}
            </div>
            <div v-if="acc.dead_reason" class="text-[10px] leading-4 text-rose-500 dark:text-rose-400 mt-0.5 break-words">
              原因: {{ acc.dead_reason }}
            </div>
          </div>

          <!-- 第 3 行：验证码 + 标签 -->
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              v-if="acc.latest_code"
              @click="copy(acc.latest_code)"
              class="inline-flex items-center space-x-1 px-2 py-0.5 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900/60 rounded text-blue-700 dark:text-blue-300 font-mono text-xs font-bold tabular-nums"
              title="点击复制验证码"
            >
              <span>⚡ {{ acc.latest_code }}</span>
              <span class="text-[10px] opacity-75">📋</span>
            </button>
            <span
              v-for="tag in acc.tags"
              :key="tag"
              class="px-2 py-0.5 bg-blue-50 dark:bg-blue-950/60 border border-blue-200/80 dark:border-blue-900/60 text-blue-700 dark:text-blue-300 rounded text-[11px] leading-tight font-medium break-all"
            >
              {{ tag }}
            </span>
            <button
              @click.stop="openTagModal(acc)"
              class="px-2 py-0.5 text-[11px] leading-tight rounded border border-zinc-200 dark:border-zinc-700 text-zinc-500 hover:text-blue-600 dark:text-zinc-400 transition shrink-0"
            >
              🏷️ {{ (!acc.tags || acc.tags.length === 0) ? '+ 标签' : '改标签' }}
            </button>
          </div>

          <!-- 第 4 行：4 个均分触控操作按钮 -->
          <div class="grid grid-cols-4 gap-1.5 pt-0.5">
            <button
              @click="copyEmail(acc.email)"
              class="py-1.5 px-1 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded text-[11px] font-medium text-center transition truncate"
            >
              {{ copiedEmail === acc.email ? '已复制 ✔' : '复制邮箱' }}
            </button>
            <button
              @click="$emit('check-one', acc.id)"
              class="py-1.5 px-1 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded text-[11px] font-medium text-center transition"
            >
              同步
            </button>
            <button
              @click="copy(acc.refresh_token)"
              class="py-1.5 px-1 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded text-[11px] font-medium text-center transition"
            >
              Token
            </button>
            <button
              @click="$emit('delete', acc.id)"
              class="py-1.5 px-1 bg-rose-50/70 dark:bg-rose-950/30 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/50 rounded text-[11px] font-medium text-center transition"
            >
              删除
            </button>
          </div>
        </div>
      </div>

      <!-- 桌面端固定列宽表格（邮箱与标签两列自适应均分剩余宽度，既保证宽屏充分展示标签，又保持同步零抖动） -->
      <table class="hidden md:table w-full min-w-[940px] table-fixed text-left text-xs border-collapse">
        <colgroup>
          <col class="w-[38px]" />
          <col class="w-[98px]" />
          <col />
          <col class="w-[102px]" />
          <col class="w-[118px]" />
          <col class="w-[76px]" />
          <col class="hidden 2xl:table-column w-[84px]" />
          <col />
          <col class="w-[196px]" />
        </colgroup>
        <thead class="bg-zinc-50 dark:bg-zinc-900/80 text-zinc-500 dark:text-zinc-400 sticky top-0 border-b border-zinc-200 dark:border-zinc-800 backdrop-blur-sm z-10">
          <tr>
            <th class="py-2.5 px-2">
              <input
                type="checkbox"
                :checked="allPageSelected"
                @change="togglePageSelection"
                aria-label="选择当前页账号"
                title="选择当前页账号"
              />
            </th>
            <th class="py-2.5 px-2 font-semibold">状态</th>
            <th class="py-2.5 px-2 font-semibold">邮箱账号</th>
            <th class="py-2.5 px-2 font-semibold">最新验证码</th>
            <th class="py-2.5 px-2 font-semibold">导入时间</th>
            <th class="py-2.5 px-2 font-semibold">最后同步</th>
            <th class="hidden 2xl:table-cell py-2.5 px-2 font-semibold">Client ID</th>
            <th class="py-2.5 px-2 font-semibold">标签与注释</th>
            <th class="py-2.5 px-2 font-semibold text-right">操作</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-zinc-100 dark:divide-zinc-800/60 text-zinc-800 dark:text-zinc-200">
          <tr
            v-for="acc in paginatedList"
            :key="acc.id"
            class="hover:bg-zinc-50/80 dark:hover:bg-zinc-900/50 transition-colors group"
          >
            <td class="py-2.5 px-2">
              <input
                type="checkbox"
                :checked="selectedIds.has(acc.id)"
                @change="toggleAccountSelection(acc.id)"
                :aria-label="`选择 ${acc.email}`"
              />
            </td>
            <!-- 状态（固定宽高 + 统一 border，防止切换状态时行高/列宽抖动） -->
            <td class="py-2.5 px-2 whitespace-nowrap">
              <span
                class="inline-flex items-center justify-center gap-1 w-[82px] h-[22px] px-1.5 rounded-full text-[11px] font-medium border"
                :class="getStatusBadgeClass(acc.status)"
                :title="acc.dead_reason || ''"
              >
                <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="getStatusDotColor(acc.status)"></span>
                <span class="truncate">{{ getStatusText(acc.status) }}</span>
              </span>
            </td>

            <!-- 邮箱账号（带一键快捷复制图标） -->
            <td class="py-2.5 px-2 font-medium select-all">
              <div class="flex items-center space-x-1.5 h-[22px] min-w-0">
                <span class="font-mono text-zinc-900 dark:text-zinc-100 truncate" :title="acc.email">{{ acc.email }}</span>
                <button
                  @click.stop="copyEmail(acc.email)"
                  class="p-0.5 text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400 transition rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
                  :title="copiedEmail === acc.email ? '已复制！' : '一键复制此邮箱'"
                >
                  <span v-if="copiedEmail === acc.email" class="text-emerald-500 font-bold text-xs">✔</span>
                  <span v-else class="text-xs">📋</span>
                </button>

                <span v-if="acc.unread_count" class="text-[10px] leading-none px-1.5 py-0.5 bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 rounded-full font-bold font-mono tabular-nums shrink-0">
                  {{ acc.unread_count }}
                </span>
              </div>
              <div v-if="acc.dead_reason" class="text-[10px] leading-4 text-rose-500 dark:text-rose-400 truncate mt-0.5" :title="acc.dead_reason">
                原因: {{ acc.dead_reason }}
              </div>
            </td>

            <!-- 最新验证码（固定高度容器防行高跳动） -->
            <td class="py-2.5 px-2 font-mono whitespace-nowrap">
              <div class="h-[22px] flex items-center">
                <div v-if="acc.latest_code" class="inline-flex items-center space-x-1 px-1.5 h-[22px] bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900/60 rounded text-blue-700 dark:text-blue-300 font-bold tabular-nums">
                  <span>⚡ {{ acc.latest_code }}</span>
                  <button
                    @click="copy(acc.latest_code)"
                    class="ml-0.5 text-[10px] opacity-70 hover:opacity-100"
                    title="复制验证码"
                  >
                    📋
                  </button>
                </div>
                <span v-else class="text-zinc-400 text-[11px]">-</span>
              </div>
            </td>

            <!-- 导入时间 -->
            <td class="py-2.5 px-2 text-zinc-500 text-[11px] whitespace-nowrap font-mono tabular-nums" :title="acc.created_at ? new Date(acc.created_at).toLocaleString() : ''">
              {{ formatDateTime(acc.created_at) }}
            </td>

            <!-- 最后同步时间（固定 24h HH:mm:ss + 等宽数字，防宽度跳变） -->
            <td class="py-2.5 px-2 text-zinc-500 text-[11px] whitespace-nowrap font-mono tabular-nums">
              {{ formatTime(acc.last_checked_at) }}
            </td>

            <!-- Client ID（超宽屏 2xl 展示，常规笔记本优先把宽度留给邮箱和标签） -->
            <td class="hidden 2xl:table-cell py-2.5 px-2 font-mono text-[11px] text-zinc-400 truncate" :title="acc.client_id">
              {{ acc.client_id ? acc.client_id.slice(0, 8) + '...' : '默认' }}
            </td>

            <!-- 标签与注释（完整展示不截断，支持点击标签或按钮直接修改） -->
            <td class="py-2.5 px-2" data-testid="account-tags-cell">
              <div class="flex flex-wrap items-center gap-1.5">
                <button
                  v-for="tag in acc.tags"
                  :key="tag"
                  type="button"
                  @click.stop="openTagModal(acc)"
                  class="px-2 py-0.5 bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/60 dark:hover:bg-blue-900/60 border border-blue-200/80 dark:border-blue-900/60 text-blue-700 dark:text-blue-300 rounded text-[11px] leading-tight font-medium break-words text-left transition"
                  :title="`${tag}（点击修改标签）`"
                >
                  {{ tag }}
                </button>
                <!-- 修改/添加标签按钮 -->
                <button
                  @click.stop="openTagModal(acc)"
                  class="px-1.5 py-0.5 text-[11px] leading-tight rounded text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition inline-flex items-center gap-0.5 shrink-0"
                  title="修改此账号的标签注释"
                >
                  <span>🏷️</span>
                  <span v-if="!acc.tags || acc.tags.length === 0">+ 标签</span>
                </button>
              </div>
            </td>

            <!-- 操作 -->
            <td class="py-2.5 px-2 text-right whitespace-nowrap">
              <div class="flex items-center justify-end space-x-1">
                <button
                  @click="copyEmail(acc.email)"
                  class="min-w-[56px] text-center px-1.5 py-1 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded text-[11px] transition"
                  title="一键复制该邮箱地址"
                >
                  {{ copiedEmail === acc.email ? '已复制 ✔' : '复制邮箱' }}
                </button>
                <button
                  @click="$emit('check-one', acc.id)"
                  class="px-1.5 py-1 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded text-[11px] transition"
                  title="单独拉取该账号"
                >
                  同步
                </button>
                <button
                  @click="copy(acc.refresh_token)"
                  class="px-1.5 py-1 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded text-[11px] transition"
                  title="复制当前最新 Token"
                >
                  Token
                </button>
                <button
                  @click="$emit('delete', acc.id)"
                  class="px-1.5 py-1 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded text-[11px] transition"
                  title="删除该账号"
                >
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <!-- 空白占位 -->
      <div v-if="filteredList.length === 0" class="p-12 text-center text-xs text-zinc-400 space-y-2">
        <p>暂无符合条件的账号</p>
      </div>
    </div>

    <!-- 底部分页控制工具栏 (针对 10,000 级海量账号秒级分页) -->
    <div
      v-if="filteredList.length > 0"
      class="px-3 sm:px-4 py-2 sm:py-2.5 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/60 flex flex-wrap items-center justify-between gap-2 sm:gap-3 text-xs text-zinc-600 dark:text-zinc-400 select-none shrink-0"
    >
      <div class="flex items-center space-x-2">
        <span>
          共 <strong class="font-mono text-zinc-900 dark:text-zinc-100">{{ filteredList.length.toLocaleString() }}</strong> 个
        </span>
        <span class="hidden sm:inline text-zinc-300 dark:text-zinc-700">|</span>
        <span class="hidden sm:inline">
          第 <strong class="font-mono text-zinc-900 dark:text-zinc-100">{{ pageStart }} - {{ pageEnd }}</strong> 项
        </span>
      </div>

      <div class="flex items-center space-x-2 sm:space-x-3">
        <!-- 每页条数选择 -->
        <div class="hidden sm:flex items-center space-x-1.5">
          <span>每页</span>
          <select
            v-model.number="pageSize"
            class="px-2 py-1 text-xs bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded text-zinc-800 dark:text-zinc-200 focus:outline-none"
          >
            <option :value="50">50 条</option>
            <option :value="100">100 条</option>
            <option :value="200">200 条</option>
            <option :value="500">500 条</option>
          </select>
        </div>

        <!-- 分页按钮 -->
        <div class="flex items-center space-x-1">
          <button
            @click="currentPage = 1"
            :disabled="currentPage <= 1"
            class="px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition"
            title="首页"
          >
            «
          </button>
          <button
            @click="currentPage = Math.max(1, currentPage - 1)"
            :disabled="currentPage <= 1"
            class="px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition"
            title="上一页"
          >
            ‹
          </button>

          <span class="px-2 py-1 font-mono text-xs text-zinc-800 dark:text-zinc-200">
            {{ currentPage }} / {{ totalPages }}
          </span>

          <button
            @click="currentPage = Math.min(totalPages, currentPage + 1)"
            :disabled="currentPage >= totalPages"
            class="px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition"
            title="下一页"
          >
            ›
          </button>
          <button
            @click="currentPage = totalPages"
            :disabled="currentPage >= totalPages"
            class="px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition"
            title="末页"
          >
            »
          </button>
        </div>

        <!-- 页码跳转 -->
        <div class="hidden sm:flex items-center space-x-1">
          <span>前往</span>
          <input
            type="number"
            min="1"
            :max="totalPages"
            v-model.lazy="jumpPageInput"
            @keydown.enter="handleJumpPage"
            class="w-12 px-1.5 py-1 text-center font-mono text-xs bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-700 rounded text-zinc-800 dark:text-zinc-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <span>页</span>
        </div>
      </div>
    </div>

    <!-- 标签修改弹窗 -->
    <div
      v-if="editingAccount"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
    >
      <div class="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl shadow-2xl w-full max-w-md overflow-hidden p-5 space-y-4">
        <div class="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-800 pb-3">
          <div class="flex items-center space-x-2">
            <span class="text-lg">🏷️</span>
            <div>
              <h3 class="text-sm font-bold text-zinc-900 dark:text-zinc-100">修改账号标签注释</h3>
              <p class="text-[11px] text-zinc-500 font-mono truncate max-w-xs">{{ editingAccount.email }}</p>
            </div>
          </div>
          <button @click="closeTagModal" class="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 text-sm">✕</button>
        </div>

        <!-- 标签 Chip 列表与添加 -->
        <div class="space-y-2">
          <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300">当前标签：</label>
          <div class="flex flex-wrap gap-1.5 min-h-[36px] p-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg">
            <span
              v-for="(t, idx) in tempTags"
              :key="idx"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-800 dark:text-blue-300 text-xs font-medium"
            >
              <span>{{ t }}</span>
              <button
                type="button"
                @click="removeTag(idx)"
                class="text-blue-500 hover:text-blue-700 dark:hover:text-blue-200 ml-0.5 text-xs font-bold"
              >
                ×
              </button>
            </span>
            <span v-if="tempTags.length === 0" class="text-zinc-400 text-xs py-0.5">暂无标签</span>
          </div>
        </div>

        <!-- 输入新标签 -->
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300">添加新标签（按回车或输入逗号）：</label>
          <div class="flex gap-2">
            <input
              v-model="newTagInput"
              type="text"
              @keydown.enter.prevent="addTagFromInput"
              placeholder="输入标签名..."
              class="flex-1 px-3 py-1.5 text-xs bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
            <button
              type="button"
              @click="addTagFromInput"
              class="px-3 py-1.5 text-xs bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 rounded-lg font-medium transition"
            >
              添加
            </button>
          </div>
        </div>

        <!-- 常用推荐预设标签 -->
        <div class="space-y-1">
          <div class="text-[11px] text-zinc-400">常用预设标签：</div>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="preset in ['测试', '主力', '备用', 'OpenAI', '批量01', '重要']"
              :key="preset"
              type="button"
              @click="addPresetTag(preset)"
              class="px-2 py-0.5 rounded text-[11px] bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-blue-50 hover:text-blue-600 dark:hover:bg-blue-950 dark:hover:text-blue-300 transition"
            >
              + {{ preset }}
            </button>
          </div>
        </div>

        <!-- 底部操作按钮 -->
        <div class="flex items-center justify-end space-x-2 pt-2 border-t border-zinc-100 dark:border-zinc-800">
          <button
            type="button"
            @click="closeTagModal"
            class="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            取消
          </button>
          <button
            type="button"
            @click="saveTags"
            :disabled="savingTags"
            class="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 disabled:opacity-50 transition"
          >
            {{ savingTags ? '保存中...' : '保存修改' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { db, type OutlookAccount, type AccountStatus } from '../../db';
import { api, getStoredToken } from '../../services/apiClient';

const props = defineProps<{
  accounts: OutlookAccount[];
  runningJobs?: number;
}>();

const emit = defineEmits<{
  (e: 'check-one', id: string): void;
  (e: 'check-selected', ids: string[]): void;
  (e: 'retry-pending'): void;
  (e: 'delete', id: string): void;
  (e: 'delete-selected', ids: string[]): void;
  (e: 'tags-updated', data: { accountId: string; tags: string[] }): void;
}>();

const retryableCount = computed(() =>
  props.accounts.filter(a => a.status === 'idle' || a.status === 'rate_limited').length
);

const search = ref('');
const statusFilter = ref<string>('all');
const sortBy = ref<string>('created_desc'); // 默认按导入时间降序
const copiedEmail = ref<string | null>(null);
const batchCopied = ref(false);
const selectedIds = ref(new Set<string>());
const selectedAccounts = computed(() => props.accounts.filter(account => selectedIds.value.has(account.id)));

watch(
  () => props.accounts.map(account => account.id),
  accountIds => {
    const availableIds = new Set(accountIds);
    selectedIds.value = new Set(Array.from(selectedIds.value).filter(id => availableIds.has(id)));
  }
);

// 分页状态管理 (针对 10,000 级数据极致流畅)
const pageSize = ref(100);
const currentPage = ref(1);
const jumpPageInput = ref(1);

// 标签编辑状态
const editingAccount = ref<OutlookAccount | null>(null);
const tempTags = ref<string[]>([]);
const newTagInput = ref('');
const savingTags = ref(false);

function openTagModal(acc: OutlookAccount) {
  editingAccount.value = acc;
  tempTags.value = [...(acc.tags || [])];
  newTagInput.value = '';
}

function closeTagModal() {
  editingAccount.value = null;
  tempTags.value = [];
  newTagInput.value = '';
}

function addTagFromInput() {
  const parts = newTagInput.value.split(/[,，]/).map(t => t.trim()).filter(Boolean);
  for (const p of parts) {
    if (!tempTags.value.includes(p)) {
      tempTags.value.push(p);
    }
  }
  newTagInput.value = '';
}

function addPresetTag(preset: string) {
  if (!tempTags.value.includes(preset)) {
    tempTags.value.push(preset);
  }
}

function removeTag(idx: number) {
  tempTags.value.splice(idx, 1);
}

async function saveTags() {
  if (!editingAccount.value) return;
  savingTags.value = true;
  const accountId = editingAccount.value.id;
  const newTagsList = Array.from(new Set(tempTags.value.map(t => t.trim()).filter(Boolean)));

  try {
    // 1. 更新本地 IndexedDB
    await db.accounts.update(accountId, { tags: newTagsList });

    // 2. 如果已登录，同步更新远端 D1 数据库
    if (getStoredToken()) {
      await api.put(`/api/accounts/${encodeURIComponent(accountId)}/tags`, {
        tags: newTagsList,
      });
    }

    // 3. 更新内存中对象引用
    editingAccount.value.tags = newTagsList;
    emit('tags-updated', { accountId, tags: newTagsList });
    closeTagModal();
  } catch (err: any) {
    alert(`保存标签失败: ${err?.message || err}`);
  } finally {
    savingTags.value = false;
  }
}

const filteredList = computed(() => {
  let list = [...props.accounts];

  if (statusFilter.value !== 'all') {
    if (statusFilter.value === 'active') {
      list = list.filter(a => a.status === 'active' || a.status === 'empty');
    } else if (statusFilter.value === 'idle') {
      // 补刷期间正在拉取的账号保持在待定列表中，防止整页瞬间闪空抖动
      list = list.filter(a => a.status === 'idle' || a.status === 'fetching' || a.status === 'refreshing');
    } else {
      list = list.filter(a => a.status === statusFilter.value);
    }
  }

  if (search.value.trim()) {
    const q = search.value.toLowerCase().trim();
    list = list.filter(a =>
      a.email.toLowerCase().includes(q) ||
      a.tags?.some(t => t.toLowerCase().includes(q)) ||
      a.latest_code?.toLowerCase().includes(q)
    );
  }

  // 排序：附带 email 次级稳定键，避免同批次导入相同时间戳在同步刷新时顺序乱跳
  list.sort((a, b) => {
    let diff = 0;
    switch (sortBy.value) {
      case 'created_asc':
        diff = (a.created_at || 0) - (b.created_at || 0);
        break;
      case 'last_checked_desc':
        diff = (b.last_checked_at || 0) - (a.last_checked_at || 0);
        break;
      case 'email_asc':
        return a.email.localeCompare(b.email);
      case 'unread_desc':
        diff = (b.unread_count || 0) - (a.unread_count || 0);
        break;
      case 'created_desc':
      default:
        diff = (b.created_at || 0) - (a.created_at || 0);
        break;
    }
    return diff !== 0 ? diff : a.email.localeCompare(b.email);
  });

  return list;
});

// 分页计算 (DOM 节点仅渲染当前页 50-500 条，杜绝 10,000 条全量渲染导致的页面假死)
const totalPages = computed(() => Math.max(1, Math.ceil(filteredList.value.length / pageSize.value)));

const paginatedList = computed(() => {
  const start = (currentPage.value - 1) * pageSize.value;
  return filteredList.value.slice(start, start + pageSize.value);
});

const allPageSelected = computed(() =>
  paginatedList.value.length > 0 && paginatedList.value.every(account => selectedIds.value.has(account.id))
);
const allFilteredSelected = computed(() =>
  filteredList.value.length > 0 && filteredList.value.every(account => selectedIds.value.has(account.id))
);

function toggleAccountSelection(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

function togglePageSelection() {
  const next = new Set(selectedIds.value);
  if (allPageSelected.value) paginatedList.value.forEach(account => next.delete(account.id));
  else paginatedList.value.forEach(account => next.add(account.id));
  selectedIds.value = next;
}

function toggleFilteredSelection() {
  const next = new Set(selectedIds.value);
  if (allFilteredSelected.value) filteredList.value.forEach(account => next.delete(account.id));
  else filteredList.value.forEach(account => next.add(account.id));
  selectedIds.value = next;
}

function clearSelection() {
  selectedIds.value = new Set();
}

function emitCheckSelected() {
  if (selectedAccounts.value.length > 0) emit('check-selected', selectedAccounts.value.map(account => account.id));
}

function emitDeleteSelected() {
  if (selectedAccounts.value.length > 0) emit('delete-selected', selectedAccounts.value.map(account => account.id));
}

const pageStart = computed(() => {
  if (filteredList.value.length === 0) return 0;
  return (currentPage.value - 1) * pageSize.value + 1;
});

const pageEnd = computed(() => {
  return Math.min(currentPage.value * pageSize.value, filteredList.value.length);
});

watch([search, statusFilter, sortBy, pageSize], () => {
  currentPage.value = 1;
  jumpPageInput.value = 1;
});

watch(currentPage, (val) => {
  jumpPageInput.value = val;
});

function handleJumpPage() {
  const p = parseInt(String(jumpPageInput.value), 10);
  if (!isNaN(p)) {
    currentPage.value = Math.max(1, Math.min(totalPages.value, p));
  }
}

function formatDateTime(ts?: number) {
  if (!ts) return '-';
  const d = new Date(ts);
  const Y = d.getFullYear();
  const M = String(d.getMonth() + 1).padStart(2, '0');
  const D = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${Y}-${M}-${D} ${h}:${m}`;
}

function formatTime(ts?: number) {
  if (!ts) return '未检测';
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function getStatusBadgeClass(status: AccountStatus) {
  switch (status) {
    case 'active':
    case 'empty':
      return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/60';
    case 'fetching':
    case 'refreshing':
      return 'bg-purple-50 text-purple-700 dark:bg-purple-950/50 dark:text-purple-300 border-purple-200 dark:border-purple-900/60';
    case 'dead':
      return 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300 border-rose-200 dark:border-rose-900/60';
    case 'rate_limited':
      return 'bg-orange-50 text-orange-700 dark:bg-orange-950/50 dark:text-orange-300 border-orange-200 dark:border-orange-900/60';
    default:
      return 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700';
  }
}

function getStatusDotColor(status: AccountStatus) {
  switch (status) {
    case 'active':
    case 'empty': return 'bg-emerald-500';
    case 'fetching':
    case 'refreshing': return 'bg-purple-500 animate-pulse';
    case 'dead': return 'bg-rose-500';
    case 'rate_limited': return 'bg-orange-500';
    default: return 'bg-zinc-400';
  }
}

function getStatusText(status: AccountStatus) {
  switch (status) {
    case 'active':
    case 'empty': return '正常';
    case 'fetching': return '拉取中...';
    case 'refreshing': return '刷新中...';
    case 'dead': return '已失效';
    case 'rate_limited': return '限流 (429)';
    default: return '待定';
  }
}

function copy(text: string) {
  navigator.clipboard.writeText(text);
}

function copyEmail(email: string) {
  navigator.clipboard.writeText(email);
  copiedEmail.value = email;
  setTimeout(() => {
    if (copiedEmail.value === email) copiedEmail.value = null;
  }, 2000);
}

function copyAllFilteredEmails() {
  const text = filteredList.value.map(a => a.email).join('\n');
  if (!text) return;
  navigator.clipboard.writeText(text);
  batchCopied.value = true;
  setTimeout(() => (batchCopied.value = false), 2000);
}
</script>
