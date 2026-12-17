/**
 * Cloudflare D1 数据库统一数据访问层与迁移服务
 * 深度优化：db.batch() 批提交、复合索引、INSERT OR IGNORE 零冗余覆写、正文元数据分离、D1 100 变量分块防护
 */

import type { EmailFilterParams } from '../../src/types/api';

export interface DbUser {
  id: string;
  username: string;
  password_hash: string;
  role: 'admin' | 'user';
  status: 'active' | 'disabled';
  created_at: number;
  last_login_at?: number;
}

export interface DbAccount {
  id: string;                      // user_id + '_' + email
  user_id: string;
  email: string;
  password?: string;
  refresh_token: string;
  client_id?: string;
  status: string;                  // 'idle' | 'fetching' | 'active' | 'empty' | 'dead' | 'rate_limited'
  dead_reason?: string;
  rate_limit_until?: number;
  last_checked_at?: number;
  last_email_received_at?: string; // 增量同步时间水位线 (ISO UTC)
  unread_count?: number;
  latest_code?: string;
  latest_code_time?: string;
  tags?: string;                   // JSON string array
  created_at: number;
}

export interface DbEmail {
  id: string;
  user_id: string;
  account_email: string;
  subject: string;
  sender_name: string;
  sender_address: string;
  received_at: string;
  body_preview: string;
  body_html?: string;
  has_body?: number;
  extracted_code?: string;
  is_junk: number;
  is_read: number;
  raw_headers?: string;
}

export interface AccountSyncPatch {
  accountId: string;
  userId: string;
  email: string;
  refresh_token?: string;
  client_id?: string;
  status: string;
  dead_reason?: string | null;
  rate_limit_until?: number | null;
  last_checked_at: number;
  last_email_received_at?: string;
  unread_count?: number;
  recalculate_unread?: boolean;
  latest_code?: string;
  latest_code_time?: string;
}

export interface EmailActionTarget {
  id: string;
  account_email: string;
  received_at: string;
  is_read: number;
}

export interface AccountSummaryUpdate {
  id: string;
  email: string;
  unread_count: number;
  last_email_received_at?: string;
  latest_code?: string | null;
  latest_code_time?: string | null;
}

// D1 单条 SQL 绑定参数硬上限为 100，IN 子句严格按 85 分块留出固定参数余量
const MAX_IN_PARAMS = 85;
const BATCH_CHUNK_SIZE = 50;

const EMAIL_METADATA_SELECT = `id, user_id, account_email, subject, sender_name, sender_address, received_at, body_preview, extracted_code, is_junk, is_read, CASE WHEN body_html IS NOT NULL AND body_html != '' THEN 1 ELSE 0 END AS has_body`;

let dbInitialized = false;
let initPromise: Promise<void> | null = null;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    email TEXT NOT NULL,
    password TEXT,
    refresh_token TEXT NOT NULL,
    client_id TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    dead_reason TEXT,
    rate_limit_until INTEGER,
    last_checked_at INTEGER,
    last_email_received_at TEXT,
    unread_count INTEGER DEFAULT 0,
    latest_code TEXT,
    latest_code_time TEXT,
    tags TEXT DEFAULT '[]',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts(email)`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_user_email ON accounts(user_id, email)`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_user_created ON accounts(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    account_email TEXT NOT NULL,
    subject TEXT,
    sender_name TEXT,
    sender_address TEXT,
    received_at TEXT,
    body_preview TEXT,
    body_html TEXT,
    extracted_code TEXT,
    is_junk INTEGER DEFAULT 0,
    is_read INTEGER DEFAULT 0,
    raw_headers TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_emails_user_account ON emails(user_id, account_email)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_received ON emails(received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_user_received ON emails(user_id, received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_user_account_received ON emails(user_id, account_email, received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_user_read ON emails(user_id, is_read)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_user_junk_read ON emails(user_id, is_junk, is_read)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_user_account_read ON emails(user_id, account_email, is_read)`
];

function cleanSql(sql: string): string {
  return sql.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

// 仅用于单元测试重置状态
export function resetDbInitStateForTest(): void {
  dbInitialized = false;
  initPromise = null;
}

// 1. 初始化数据库表结构、索引与存量表平滑迁移（单次 db.batch() + 并发去重）
export async function initDatabase(db: D1Database): Promise<void> {
  if (dbInitialized) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const stmts = SCHEMA_STATEMENTS.map(rawSql => db.prepare(cleanSql(rawSql)));
      await db.batch(stmts);

      // 存量库平滑迁移：补充 accounts.last_email_received_at 增量水位线字段
      const colsRes = await db.prepare('PRAGMA table_info(accounts)').all<{ name: string }>();
      const cols = colsRes.results || [];
      if (!cols.some(c => c.name === 'last_email_received_at')) {
        await db.prepare('ALTER TABLE accounts ADD COLUMN last_email_received_at TEXT').run();
      }

      dbInitialized = true;
    } catch (err) {
      initPromise = null;
      throw err;
    }
  })();

  return initPromise;
}

// 2. 启动聚合查询（1 次 db.batch() 替代 /auth/me + /accounts + /emails 三次往返）
export async function getBootstrapData(
  db: D1Database,
  userId: string,
  emailLimit = 200
): Promise<{
  user: Omit<DbUser, 'password_hash'> | null;
  accounts: DbAccount[];
  emails: DbEmail[];
}> {
  await initDatabase(db);
  const safeLimit = Math.min(Math.max(1, emailLimit), 1000);

  const results = await db.batch([
    db.prepare('SELECT id, username, role, status, created_at, last_login_at FROM users WHERE id = ?').bind(userId),
    db.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at DESC').bind(userId),
    db.prepare(`SELECT ${EMAIL_METADATA_SELECT} FROM emails WHERE user_id = ? ORDER BY received_at DESC LIMIT ?`).bind(userId, safeLimit),
  ]);

  const userRows = (results[0]?.results || []) as Array<Omit<DbUser, 'password_hash'>>;
  const accountRows = (results[1]?.results || []) as DbAccount[];
  const emailRows = (results[2]?.results || []) as DbEmail[];

  return {
    user: userRows[0] || null,
    accounts: accountRows,
    emails: emailRows,
  };
}

// 3. 用户操作
export async function getUserCount(db: D1Database): Promise<number> {
  await initDatabase(db);
  const row = await db.prepare('SELECT COUNT(*) as cnt FROM users').first<{ cnt: number }>();
  return row?.cnt || 0;
}

export async function findUserByUsername(db: D1Database, username: string): Promise<DbUser | null> {
  await initDatabase(db);
  const normalized = username.trim().toLowerCase();
  // 直接等值匹配命中 idx_users_username 索引，避免 LOWER(username) 全表扫描
  const exact = await db.prepare('SELECT * FROM users WHERE username = ?').bind(normalized).first<DbUser>();
  if (exact) return exact;
  // 极少数历史大小写不一致数据的兼容回退
  return db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').bind(normalized).first<DbUser>();
}

export async function findUserById(db: D1Database, id: string): Promise<DbUser | null> {
  await initDatabase(db);
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<DbUser>();
}

export async function createUser(db: D1Database, user: DbUser): Promise<void> {
  await initDatabase(db);
  await db.prepare(cleanSql(`
    INSERT INTO users (id, username, password_hash, role, status, created_at, last_login_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)).bind(
    user.id,
    user.username.trim().toLowerCase(),
    user.password_hash,
    user.role,
    user.status,
    user.created_at,
    user.last_login_at || null
  ).run();
}

export async function listAllUsers(db: D1Database): Promise<Array<Omit<DbUser, 'password_hash'> & { account_count: number }>> {
  await initDatabase(db);
  const res = await db.prepare(cleanSql(`
    SELECT u.id, u.username, u.role, u.status, u.created_at, u.last_login_at,
           COUNT(a.id) as account_count
    FROM users u
    LEFT JOIN accounts a ON u.id = a.user_id
    GROUP BY u.id
    ORDER BY u.created_at ASC
  `)).all<any>();
  return res.results || [];
}

export async function updateUser(db: D1Database, id: string, updates: Partial<DbUser>): Promise<void> {
  await initDatabase(db);
  const fields: string[] = [];
  const values: any[] = [];

  if (updates.role !== undefined) {
    fields.push('role = ?');
    values.push(updates.role);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }
  if (updates.password_hash !== undefined) {
    fields.push('password_hash = ?');
    values.push(updates.password_hash);
  }
  if (updates.last_login_at !== undefined) {
    fields.push('last_login_at = ?');
    values.push(updates.last_login_at);
  }

  if (fields.length === 0) return;

  values.push(id);
  const sql = `UPDATE users SET ${fields.join(', ')} WHERE id = ?`;
  await db.prepare(sql).bind(...values).run();
}

export async function deleteUserAndData(db: D1Database, id: string): Promise<void> {
  await initDatabase(db);
  await db.batch([
    db.prepare('DELETE FROM emails WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM accounts WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM users WHERE id = ?').bind(id),
  ]);
}

// 4. 账号凭据操作 (用户隔离)
export async function listAccountsByUser(
  db: D1Database,
  userId: string,
  options?: { limit?: number; offset?: number }
): Promise<DbAccount[]> {
  await initDatabase(db);
  if (options?.limit !== undefined) {
    const limit = Math.max(1, options.limit);
    const offset = Math.max(0, options.offset || 0);
    const res = await db.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .bind(userId, limit, offset)
      .all<DbAccount>();
    return res.results || [];
  }

  const res = await db.prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at DESC')
    .bind(userId)
    .all<DbAccount>();
  return res.results || [];
}

export async function getAccountById(db: D1Database, userId: string, accountId: string): Promise<DbAccount | null> {
  await initDatabase(db);
  return db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?')
    .bind(accountId, userId)
    .first<DbAccount>();
}

export async function getAccountsByIds(db: D1Database, userId: string, accountIds: string[]): Promise<DbAccount[]> {
  if (accountIds.length === 0) return [];
  await initDatabase(db);
  const uniqueIds = Array.from(new Set(accountIds));
  const chunks = chunkArray(uniqueIds, MAX_IN_PARAMS);
  const stmts = chunks.map(chunk => {
    const placeholders = chunk.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM accounts WHERE user_id = ? AND id IN (${placeholders})`).bind(userId, ...chunk);
  });
  const batchRes = await db.batch(stmts);
  const all: DbAccount[] = [];
  for (const r of batchRes) {
    if (r.results) all.push(...(r.results as DbAccount[]));
  }
  return all;
}

export async function getAccountsByEmails(db: D1Database, userId: string, emails: string[]): Promise<DbAccount[]> {
  if (emails.length === 0) return [];
  await initDatabase(db);
  const uniqueEmails = Array.from(new Set(emails.map(e => e.trim().toLowerCase()).filter(Boolean)));
  if (uniqueEmails.length === 0) return [];
  const chunks = chunkArray(uniqueEmails, MAX_IN_PARAMS);
  const stmts = chunks.map(chunk => {
    const placeholders = chunk.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM accounts WHERE user_id = ? AND email IN (${placeholders})`).bind(userId, ...chunk);
  });
  const batchRes = await db.batch(stmts);
  const all: DbAccount[] = [];
  for (const r of batchRes) {
    if (r.results) all.push(...(r.results as DbAccount[]));
  }
  return all;
}

export async function saveAccount(db: D1Database, account: DbAccount): Promise<void> {
  await initDatabase(db);
  await db.prepare(cleanSql(`
    INSERT INTO accounts (
      id, user_id, email, password, refresh_token, client_id,
      status, dead_reason, rate_limit_until, last_checked_at, last_email_received_at,
      unread_count, latest_code, latest_code_time, tags, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      refresh_token = excluded.refresh_token,
      password = COALESCE(excluded.password, accounts.password),
      client_id = COALESCE(excluded.client_id, accounts.client_id),
      status = excluded.status,
      dead_reason = excluded.dead_reason,
      rate_limit_until = excluded.rate_limit_until,
      last_checked_at = excluded.last_checked_at,
      last_email_received_at = COALESCE(excluded.last_email_received_at, accounts.last_email_received_at),
      unread_count = excluded.unread_count,
      latest_code = COALESCE(excluded.latest_code, accounts.latest_code),
      latest_code_time = COALESCE(excluded.latest_code_time, accounts.latest_code_time),
      tags = excluded.tags
  `)).bind(
    account.id,
    account.user_id,
    account.email,
    account.password || null,
    account.refresh_token,
    account.client_id || null,
    account.status,
    account.dead_reason || null,
    account.rate_limit_until || null,
    account.last_checked_at || null,
    account.last_email_received_at || null,
    account.unread_count || 0,
    account.latest_code || null,
    account.latest_code_time || null,
    account.tags || '[]',
    account.created_at
  ).run();
}

/**
 * 批量分批导入账号 (D1 batch 优化，单批 50 条，避免 Worker 超时与 CPU 溢出)
 */
export async function saveAccountsBatch(db: D1Database, accounts: DbAccount[]): Promise<number> {
  if (accounts.length === 0) return 0;
  await initDatabase(db);

  const INSERT_SQL = cleanSql(`
    INSERT INTO accounts (
      id, user_id, email, password, refresh_token, client_id,
      status, dead_reason, rate_limit_until, last_checked_at, last_email_received_at,
      unread_count, latest_code, latest_code_time, tags, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      refresh_token = excluded.refresh_token,
      password = COALESCE(excluded.password, accounts.password),
      client_id = COALESCE(excluded.client_id, accounts.client_id),
      status = excluded.status,
      dead_reason = excluded.dead_reason,
      rate_limit_until = excluded.rate_limit_until,
      last_checked_at = COALESCE(excluded.last_checked_at, accounts.last_checked_at),
      last_email_received_at = COALESCE(excluded.last_email_received_at, accounts.last_email_received_at),
      unread_count = COALESCE(accounts.unread_count, excluded.unread_count),
      latest_code = COALESCE(excluded.latest_code, accounts.latest_code),
      latest_code_time = COALESCE(excluded.latest_code_time, accounts.latest_code_time),
      tags = excluded.tags
  `);

  let savedCount = 0;

  for (const chunk of chunkArray(accounts, BATCH_CHUNK_SIZE)) {
    const statements = chunk.map(account =>
      db.prepare(INSERT_SQL).bind(
        account.id,
        account.user_id,
        account.email,
        account.password || null,
        account.refresh_token,
        account.client_id || null,
        account.status,
        account.dead_reason || null,
        account.rate_limit_until || null,
        account.last_checked_at || null,
        account.last_email_received_at || null,
        account.unread_count || 0,
        account.latest_code || null,
        account.latest_code_time || null,
        account.tags || '[]',
        account.created_at
      )
    );
    await db.batch(statements);
    savedCount += chunk.length;
  }

  return savedCount;
}

export async function updateAccountTags(
  db: D1Database,
  userId: string,
  accountId: string,
  tags: string[]
): Promise<void> {
  await initDatabase(db);
  await db.prepare(cleanSql('UPDATE accounts SET tags = ? WHERE id = ? AND user_id = ?'))
    .bind(JSON.stringify(tags), accountId, userId)
    .run();
}

function buildAccountSyncPatchStatement(db: D1Database, patch: AccountSyncPatch): D1PreparedStatement {
  const fields = [
    'status = ?',
    'dead_reason = ?',
    'rate_limit_until = ?',
    'last_checked_at = ?'
  ];
  const values: any[] = [
    patch.status,
    patch.dead_reason || null,
    patch.rate_limit_until || null,
    patch.last_checked_at
  ];

  if (patch.refresh_token) {
    fields.push('refresh_token = ?');
    values.push(patch.refresh_token);
  }
  if (patch.client_id) {
    fields.push('client_id = ?');
    values.push(patch.client_id);
  }
  if (patch.last_email_received_at) {
    fields.push('last_email_received_at = CASE WHEN last_email_received_at IS NULL OR last_email_received_at < ? THEN ? ELSE last_email_received_at END');
    values.push(patch.last_email_received_at, patch.last_email_received_at);
  }
  if (patch.recalculate_unread) {
    fields.push('unread_count = (SELECT COUNT(*) FROM emails WHERE user_id = ? AND account_email = ? AND is_read = 0)');
    values.push(patch.userId, patch.email.toLowerCase());
  } else if (patch.unread_count !== undefined) {
    fields.push('unread_count = ?');
    values.push(patch.unread_count);
  }
  if (patch.latest_code) {
    fields.push('latest_code = ?');
    values.push(patch.latest_code);
  }
  if (patch.latest_code_time) {
    fields.push('latest_code_time = ?');
    values.push(patch.latest_code_time);
  }

  values.push(patch.accountId);
  return db.prepare(`UPDATE accounts SET ${fields.join(', ')} WHERE id = ?`).bind(...values);
}

export async function updateAccountSyncResult(
  db: D1Database,
  accountId: string,
  updates: {
    refresh_token?: string;
    client_id?: string;
    status: string;
    dead_reason?: string;
    rate_limit_until?: number;
    last_checked_at: number;
    last_email_received_at?: string;
    unread_count?: number;
    latest_code?: string;
    latest_code_time?: string;
  }
): Promise<void> {
  await initDatabase(db);
  const stmt = buildAccountSyncPatchStatement(db, {
    accountId,
    userId: '',
    email: '',
    ...updates,
  });
  await stmt.run();
}

export async function updateAccountsRefreshTokensBatch(
  db: D1Database,
  updates: Array<{ id: string; refresh_token: string; client_id?: string }>
): Promise<void> {
  if (updates.length === 0) return;
  await initDatabase(db);
  const stmts = updates.map(u =>
    db.prepare('UPDATE accounts SET refresh_token = ?, client_id = COALESCE(?, client_id) WHERE id = ?')
      .bind(u.refresh_token, u.client_id || null, u.id)
  );
  for (const chunk of chunkArray(stmts, BATCH_CHUNK_SIZE)) {
    await db.batch(chunk);
  }
}

export async function deleteAccount(db: D1Database, userId: string, accountId: string): Promise<void> {
  await initDatabase(db);
  const acc = await db.prepare('SELECT email FROM accounts WHERE id = ? AND user_id = ?')
    .bind(accountId, userId)
    .first<{ email: string }>();

  const stmts: D1PreparedStatement[] = [];
  if (acc) {
    stmts.push(
      db.prepare('DELETE FROM emails WHERE user_id = ? AND account_email = ?')
        .bind(userId, acc.email.toLowerCase())
    );
  }
  stmts.push(
    db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').bind(accountId, userId)
  );
  await db.batch(stmts);
}

export async function deleteAccounts(db: D1Database, userId: string, accountIds: string[]): Promise<number> {
  const uniqueIds = Array.from(new Set(accountIds.map(id => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;
  await initDatabase(db);

  let deletedCount = 0;
  for (const idGroup of chunkArray(uniqueIds, MAX_IN_PARAMS * 25)) {
    const statements: D1PreparedStatement[] = [];
    for (const ids of chunkArray(idGroup, MAX_IN_PARAMS)) {
      const placeholders = ids.map(() => '?').join(',');
      statements.push(
        db.prepare(`
          DELETE FROM emails
          WHERE user_id = ?
            AND account_email IN (
              SELECT email FROM accounts WHERE user_id = ? AND id IN (${placeholders})
            )
        `).bind(userId, userId, ...ids),
        db.prepare(`DELETE FROM accounts WHERE user_id = ? AND id IN (${placeholders})`)
          .bind(userId, ...ids)
      );
    }

    const results = await db.batch(statements);
    for (let i = 1; i < results.length; i += 2) {
      deletedCount += results[i]?.meta?.changes || 0;
    }
  }
  return deletedCount;
}

export async function purgeDeadAccounts(db: D1Database, userId: string): Promise<number> {
  await initDatabase(db);
  const results = await db.batch([
    db.prepare(cleanSql(`
      DELETE FROM emails
      WHERE user_id = ?
        AND account_email IN (SELECT email FROM accounts WHERE user_id = ? AND status = 'dead')
    `)).bind(userId, userId),
    db.prepare("DELETE FROM accounts WHERE user_id = ? AND status = 'dead'").bind(userId),
  ]);
  return results[1]?.meta?.changes || 0;
}

// 5. 邮件缓存与批处理操作
export async function listEmailsByUser(
  db: D1Database,
  userId: string,
  options?: {
    accountEmail?: string;
    isJunk?: boolean;
    hasCode?: boolean;
    unreadOnly?: boolean;
    search?: string;
    limit?: number;
    offset?: number;
    includeBody?: boolean;
  }
): Promise<DbEmail[]> {
  await initDatabase(db);
  const selectCols = options?.includeBody ? '*' : EMAIL_METADATA_SELECT;
  let query = `SELECT ${selectCols} FROM emails WHERE user_id = ?`;
  const params: any[] = [userId];

  if (options?.accountEmail) {
    query += ' AND account_email = ?';
    params.push(options.accountEmail.toLowerCase());
  }

  if (options?.isJunk !== undefined) {
    query += ' AND is_junk = ?';
    params.push(options.isJunk ? 1 : 0);
  }

  if (options?.hasCode) {
    query += ' AND extracted_code IS NOT NULL AND extracted_code != ""';
  }

  if (options?.unreadOnly) {
    query += ' AND is_read = 0';
  }

  if (options?.search) {
    const s = `%${options.search.toLowerCase()}%`;
    query += ' AND (LOWER(subject) LIKE ? OR LOWER(sender_name) LIKE ? OR LOWER(sender_address) LIKE ? OR LOWER(account_email) LIKE ? OR LOWER(body_preview) LIKE ? OR LOWER(extracted_code) LIKE ?)';
    params.push(s, s, s, s, s, s);
  }

  query += ' ORDER BY received_at DESC LIMIT ? OFFSET ?';
  params.push(options?.limit || 200, Math.max(0, options?.offset || 0));

  const res = await db.prepare(query).bind(...params).all<DbEmail>();
  return res.results || [];
}

export async function getEmailById(db: D1Database, userId: string, emailId: string): Promise<DbEmail | null> {
  await initDatabase(db);
  return db.prepare('SELECT * FROM emails WHERE id = ? AND user_id = ?')
    .bind(emailId, userId)
    .first<DbEmail>();
}

const INSERT_EMAIL_IGNORE_SQL = cleanSql(`
  INSERT OR IGNORE INTO emails (
    id, user_id, account_email, subject, sender_name, sender_address,
    received_at, body_preview, body_html, extracted_code, is_junk, is_read, raw_headers
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

function buildEmailInsertStatement(db: D1Database, mail: DbEmail): D1PreparedStatement {
  return db.prepare(INSERT_EMAIL_IGNORE_SQL).bind(
    mail.id,
    mail.user_id,
    mail.account_email,
    mail.subject,
    mail.sender_name,
    mail.sender_address,
    mail.received_at,
    mail.body_preview,
    mail.body_html || null,
    mail.extracted_code || null,
    mail.is_junk,
    mail.is_read,
    mail.raw_headers || null
  );
}

/**
 * 批量写入新邮件：使用 INSERT OR IGNORE + db.batch()，重复邮件 0 写入
 */
export async function saveEmails(db: D1Database, emails: DbEmail[]): Promise<number> {
  if (emails.length === 0) return 0;
  await initDatabase(db);

  let inserted = 0;
  for (const chunk of chunkArray(emails, BATCH_CHUNK_SIZE)) {
    const stmts = chunk.map(mail => buildEmailInsertStatement(db, mail));
    const results = await db.batch(stmts);
    for (const r of results) {
      inserted += Number(r.meta?.changes || 0);
    }
  }
  return inserted;
}

/**
 * 将一批同步的新邮件与变化账号合并到最少次数的 db.batch() 落盘
 * 先写邮件再更新账号（保证 recalculate_unread 子查询统计到刚插入的新邮件）
 */
export async function commitSyncBatch(
  db: D1Database,
  accountPatches: AccountSyncPatch[],
  emailsToInsert: DbEmail[]
): Promise<{ insertedEmails: number; updatedAccounts: number }> {
  if (accountPatches.length === 0 && emailsToInsert.length === 0) {
    return { insertedEmails: 0, updatedAccounts: 0 };
  }
  await initDatabase(db);

  const stmts: D1PreparedStatement[] = [];
  for (const mail of emailsToInsert) {
    stmts.push(buildEmailInsertStatement(db, mail));
  }
  for (const patch of accountPatches) {
    stmts.push(buildAccountSyncPatchStatement(db, patch));
  }

  let insertedEmails = 0;
  let idx = 0;
  for (const chunk of chunkArray(stmts, BATCH_CHUNK_SIZE)) {
    const results = await db.batch(chunk);
    for (const r of results) {
      if (idx < emailsToInsert.length) {
        insertedEmails += Number(r.meta?.changes || 0);
      }
      idx++;
    }
  }

  return { insertedEmails, updatedAccounts: accountPatches.length };
}

export async function updateEmailReadStatus(
  db: D1Database,
  userId: string,
  emailId: string,
  isRead: boolean
): Promise<EmailActionTarget | null> {
  await initDatabase(db);
  const existing = await db.prepare('SELECT id, account_email, received_at, is_read FROM emails WHERE id = ? AND user_id = ?')
    .bind(emailId, userId)
    .first<EmailActionTarget>();
  if (!existing) return null;

  await db.batch([
    db.prepare('UPDATE emails SET is_read = ? WHERE id = ? AND user_id = ?')
      .bind(isRead ? 1 : 0, emailId, userId),
    db.prepare(cleanSql(`
      UPDATE accounts
      SET unread_count = (SELECT COUNT(*) FROM emails WHERE user_id = ? AND account_email = ? AND is_read = 0)
      WHERE user_id = ? AND email = ?
    `)).bind(userId, existing.account_email.toLowerCase(), userId, existing.account_email.toLowerCase()),
  ]);
  return existing;
}

export async function deleteEmail(
  db: D1Database,
  userId: string,
  emailId: string
): Promise<EmailActionTarget | null> {
  await initDatabase(db);
  const existing = await db.prepare('SELECT id, account_email, received_at, is_read FROM emails WHERE id = ? AND user_id = ?')
    .bind(emailId, userId)
    .first<EmailActionTarget>();
  if (!existing) return null;

  await batchDeleteEmails(db, userId, [existing]);
  return existing;
}

/**
 * 按 IDs 或当前视图筛选条件查询待批量/一键操作的邮件目标
 */
export async function queryEmailsForBatchAction(
  db: D1Database,
  userId: string,
  criteria: { ids?: string[]; filter?: EmailFilterParams; onlyUnread?: boolean }
): Promise<EmailActionTarget[]> {
  await initDatabase(db);

  if (criteria.ids && criteria.ids.length > 0) {
    const uniqueIds = Array.from(new Set(criteria.ids.filter(Boolean)));
    const chunks = chunkArray(uniqueIds, MAX_IN_PARAMS);
    const stmts = chunks.map(chunk => {
      const placeholders = chunk.map(() => '?').join(',');
      return db.prepare(
        `SELECT id, account_email, received_at, is_read FROM emails WHERE user_id = ? AND id IN (${placeholders})`
      ).bind(userId, ...chunk);
    });
    const batchRes = await db.batch(stmts);
    const out: EmailActionTarget[] = [];
    for (const r of batchRes) {
      if (r.results) out.push(...(r.results as EmailActionTarget[]));
    }
    return out;
  }

  const filter = criteria.filter || {};
  let query = 'SELECT id, account_email, received_at, is_read FROM emails WHERE user_id = ?';
  const params: any[] = [userId];

  if (filter.account_email) {
    query += ' AND account_email = ?';
    params.push(filter.account_email.trim().toLowerCase());
  }

  if (filter.folder === 'inbox') {
    query += ' AND is_junk = 0';
  } else if (filter.folder === 'junk') {
    query += ' AND is_junk = 1';
  } else if (filter.folder === 'code_radar') {
    query += ' AND extracted_code IS NOT NULL AND extracted_code != ""';
  }

  if (filter.sub_filter === 'unread' || criteria.onlyUnread) {
    query += ' AND is_read = 0';
  } else if (filter.sub_filter === 'code') {
    query += ' AND extracted_code IS NOT NULL AND extracted_code != ""';
  }

  if (filter.search && filter.search.trim()) {
    const s = `%${filter.search.trim().toLowerCase()}%`;
    query += ' AND (LOWER(subject) LIKE ? OR LOWER(sender_name) LIKE ? OR LOWER(sender_address) LIKE ? OR LOWER(account_email) LIKE ? OR LOWER(body_preview) LIKE ? OR LOWER(extracted_code) LIKE ?)';
    params.push(s, s, s, s, s, s);
  }

  const res = await db.prepare(query).bind(...params).all<EmailActionTarget>();
  return res.results || [];
}

async function fetchAccountSummaryUpdates(
  db: D1Database,
  userId: string,
  accountEmails: string[]
): Promise<AccountSummaryUpdate[]> {
  if (accountEmails.length === 0) return [];
  const chunks = chunkArray(accountEmails, MAX_IN_PARAMS);
  const stmts = chunks.map(chunk => {
    const placeholders = chunk.map(() => '?').join(',');
    return db.prepare(
      `SELECT id, email, unread_count, last_email_received_at, latest_code, latest_code_time FROM accounts WHERE user_id = ? AND email IN (${placeholders})`
    ).bind(userId, ...chunk);
  });
  const res = await db.batch(stmts);
  const updates: AccountSummaryUpdate[] = [];
  for (const r of res) {
    if (r.results) {
      for (const row of r.results as any[]) {
        updates.push({
          id: row.id,
          email: row.email,
          unread_count: Number(row.unread_count || 0),
          last_email_received_at: row.last_email_received_at || undefined,
          latest_code: row.latest_code ?? null,
          latest_code_time: row.latest_code_time ?? null,
        });
      }
    }
  }
  return updates;
}

/**
 * 批量/一键标记已读或未读（D1 分块 <= 85 防 100 变量上限 + 同步重算账号未读数）
 */
export async function batchUpdateEmailsRead(
  db: D1Database,
  userId: string,
  targets: EmailActionTarget[],
  isRead: boolean
): Promise<{ affectedCount: number; updatedAccounts: AccountSummaryUpdate[] }> {
  if (targets.length === 0) {
    return { affectedCount: 0, updatedAccounts: [] };
  }
  await initDatabase(db);

  const ids = targets.map(t => t.id);
  const affectedEmails = Array.from(new Set(targets.map(t => t.account_email.toLowerCase())));
  const readVal = isRead ? 1 : 0;

  const stmts: D1PreparedStatement[] = [];
  for (const chunk of chunkArray(ids, MAX_IN_PARAMS)) {
    const placeholders = chunk.map(() => '?').join(',');
    stmts.push(
      db.prepare(`UPDATE emails SET is_read = ? WHERE user_id = ? AND id IN (${placeholders})`)
        .bind(readVal, userId, ...chunk)
    );
  }
  for (const accEmail of affectedEmails) {
    stmts.push(
      db.prepare(cleanSql(`
        UPDATE accounts
        SET unread_count = (SELECT COUNT(*) FROM emails WHERE user_id = ? AND account_email = ? AND is_read = 0)
        WHERE user_id = ? AND email = ?
      `)).bind(userId, accEmail, userId, accEmail)
    );
  }

  for (const chunk of chunkArray(stmts, BATCH_CHUNK_SIZE)) {
    await db.batch(chunk);
  }

  const updatedAccounts = await fetchAccountSummaryUpdates(db, userId, affectedEmails);
  return { affectedCount: ids.length, updatedAccounts };
}

/**
 * 批量/一键删除邮件（先推进账号增量水位线防复活，再分块 DELETE，并重算未读数与最新验证码）
 */
export async function batchDeleteEmails(
  db: D1Database,
  userId: string,
  targets: EmailActionTarget[]
): Promise<{ affectedCount: number; updatedAccounts: AccountSummaryUpdate[] }> {
  if (targets.length === 0) {
    return { affectedCount: 0, updatedAccounts: [] };
  }
  await initDatabase(db);

  const ids = targets.map(t => t.id);
  const maxReceivedByAccount = new Map<string, string>();
  for (const t of targets) {
    const emailKey = t.account_email.toLowerCase();
    const prev = maxReceivedByAccount.get(emailKey);
    if (t.received_at && (!prev || t.received_at > prev)) {
      maxReceivedByAccount.set(emailKey, t.received_at);
    }
  }
  const affectedEmails = Array.from(new Set(targets.map(t => t.account_email.toLowerCase())));

  const stmts: D1PreparedStatement[] = [];

  // 1. 推进受影响账号的 last_email_received_at 增量水位线（防止已删邮件下次同步复活）
  for (const [accEmail, maxRec] of maxReceivedByAccount.entries()) {
    stmts.push(
      db.prepare(cleanSql(`
        UPDATE accounts
        SET last_email_received_at = CASE
          WHEN last_email_received_at IS NULL OR last_email_received_at < ? THEN ?
          ELSE last_email_received_at
        END
        WHERE user_id = ? AND email = ?
      `)).bind(maxRec, maxRec, userId, accEmail)
    );
  }

  // 2. 分块删除邮件
  for (const chunk of chunkArray(ids, MAX_IN_PARAMS)) {
    const placeholders = chunk.map(() => '?').join(',');
    stmts.push(
      db.prepare(`DELETE FROM emails WHERE user_id = ? AND id IN (${placeholders})`)
        .bind(userId, ...chunk)
    );
  }

  // 3. 重算受影响账号的未读数与最新验证码
  for (const accEmail of affectedEmails) {
    stmts.push(
      db.prepare(cleanSql(`
        UPDATE accounts
        SET
          unread_count = (SELECT COUNT(*) FROM emails WHERE user_id = ? AND account_email = ? AND is_read = 0),
          latest_code = (SELECT extracted_code FROM emails WHERE user_id = ? AND account_email = ? AND extracted_code IS NOT NULL AND extracted_code != '' ORDER BY received_at DESC LIMIT 1),
          latest_code_time = (SELECT received_at FROM emails WHERE user_id = ? AND account_email = ? AND extracted_code IS NOT NULL AND extracted_code != '' ORDER BY received_at DESC LIMIT 1)
        WHERE user_id = ? AND email = ?
      `)).bind(userId, accEmail, userId, accEmail, userId, accEmail, userId, accEmail)
    );
  }

  for (const chunk of chunkArray(stmts, BATCH_CHUNK_SIZE)) {
    await db.batch(chunk);
  }

  const updatedAccounts = await fetchAccountSummaryUpdates(db, userId, affectedEmails);
  return { affectedCount: ids.length, updatedAccounts };
}
