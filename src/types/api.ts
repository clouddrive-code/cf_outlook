// 1. Token 刷新契约
export interface RefreshTokenRequest {
  refresh_token: string;
  client_id?: string;
}

export interface RefreshTokenResponse {
  success: boolean;
  access_token?: string;
  expires_in?: number;
  new_refresh_token?: string;
  client_id?: string;
  error?: string;
  is_dead?: boolean;
  requires_reauth?: boolean;
  configuration_error?: boolean;
}

// 2. 邮件拉取契约
export interface MailListRequest {
  access_token?: string;
  refresh_token?: string;
  client_id?: string;
  top?: number;
  include_junk?: boolean;
  since?: string;
}

export interface MailRecipient {
  emailAddress?: {
    name?: string;
    address?: string;
  };
}

export interface GraphMessageItem {
  id: string;
  subject?: string;
  receivedDateTime?: string;
  from?: MailRecipient;
  bodyPreview?: string;
  body?: {
    contentType?: string;
    content?: string;
  };
  isRead?: boolean;
  toRecipients?: MailRecipient[];
  ccRecipients?: MailRecipient[];
  internetMessageHeaders?: Array<{ name: string; value: string }>;
  __is_junk?: boolean;
}

export interface MailListResponse {
  success: boolean;
  messages?: GraphMessageItem[];
  new_refresh_token?: string;
  client_id?: string;
  error?: string;
}

// 3. 轻量化邮件元数据与详情契约
export interface EmailSummaryItem {
  id: string;
  user_id?: string;
  account_email: string;
  subject: string;
  sender_name: string;
  sender_address: string;
  received_at: string;
  body_preview: string;
  body_html?: string;
  has_body?: number | boolean;
  extracted_code?: string;
  is_junk: number | boolean;
  is_read: number | boolean;
  raw_headers?: string | Array<{ name: string; value: string }>;
}

// 4. 启动聚合接口契约 (/api/bootstrap)
export interface BootstrapResponse {
  success: boolean;
  user: {
    id: string;
    username: string;
    role: 'admin' | 'user';
    status: 'active' | 'disabled';
    created_at?: number;
    last_login_at?: number;
  };
  accounts: any[];
  emails: EmailSummaryItem[];
  server_time: number;
}

// 5. SSE 流式批量同步契约 (/api/accounts/sync-stream)
export interface SyncStreamRequest {
  account_ids: string[];
  access_tokens?: Record<string, string>;
  force_full?: boolean;
  retry_dead_ids?: string[];
}

export interface SyncStreamAccountEvent {
  account: any;
  emails: EmailSummaryItem[];
  new_count: number;
  access_token?: string;
  expires_in?: number;
  db_skipped?: boolean;
  error?: string;
}

export interface SyncStreamDoneEvent {
  synced_count: number;
  remaining_ids: string[];
  skipped_writes: number;
  db_flushed: boolean;
  subrequests_used?: number;
}

// 6. 邮件筛选与批量/一键操作契约
export interface EmailFilterParams {
  account_email?: string;
  folder?: 'inbox' | 'code_radar' | 'junk';
  sub_filter?: 'all' | 'unread' | 'code';
  search?: string;
}

export interface BatchEmailReadRequest {
  ids?: string[];
  filter?: EmailFilterParams;
  is_read: boolean;
  sync_remote?: boolean;
  remote_only?: boolean;
  access_tokens?: Record<string, string>;
}

export interface BatchEmailDeleteRequest {
  ids?: string[];
  filter?: EmailFilterParams;
  sync_remote?: boolean;
  remote_only?: boolean;
  access_tokens?: Record<string, string>;
}

export interface RemoteSyncSummary {
  attempted: number;
  succeeded: number;
  failed: number;
  skipped?: number;
  permission_denied_accounts: string[];
  rate_limited_accounts: string[];
  pending_ids: string[];
  pending_items?: Array<{ id: string; account_email: string }>;
  new_access_tokens?: Record<string, { access_token: string; expires_in: number }>;
}

export interface BatchEmailActionResponse {
  success: boolean;
  affected_count: number;
  affected_ids: string[];
  updated_accounts: Array<{
    id: string;
    email: string;
    unread_count: number;
    last_email_received_at?: string;
    latest_code?: string | null;
    latest_code_time?: string | null;
  }>;
  remote_sync?: RemoteSyncSummary;
  error?: string;
}

export interface BatchProgressStatus {
  active: boolean;
  action: 'read' | 'unread' | 'delete';
  label: string;
  stage: string;
  processed: number;
  total: number;
  round: number;
  elapsedSec: number;
}
