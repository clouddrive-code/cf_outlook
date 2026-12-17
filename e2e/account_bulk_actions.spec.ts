import { test, expect } from '@playwright/test';

test('select, test, and delete accounts in bulk', async ({ page }) => {
  const userId = 'usr_bulk_e2e';
  const accounts = [
    { id: `${userId}_active@outlook.com`, email: 'active@outlook.com', status: 'idle' },
    { id: `${userId}_dead@outlook.com`, email: 'dead@outlook.com', status: 'dead' },
    { id: `${userId}_third@outlook.com`, email: 'third@outlook.com', status: 'idle' },
  ].map((account, index) => ({
    ...account,
    user_id: userId,
    refresh_token: `rt_${index}`,
    client_id: 'personal-app-client-id',
    tags: '[]',
    created_at: Date.now() - index,
  }));
  let syncRequest: any;
  let deleteRequest: any;

  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/bootstrap' && request.method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          user: { id: userId, username: 'bulk_tester', role: 'user', status: 'active' },
          accounts,
          emails: [],
          server_time: Date.now(),
        }),
      });
    }

    if (url.pathname === '/api/accounts/sync-stream' && request.method() === 'POST') {
      syncRequest = request.postDataJSON();
      const events = accounts
        .filter(account => syncRequest.account_ids.includes(account.id))
        .map(account => ({
          event: 'account',
          data: {
            account: { ...account, status: 'active', last_checked_at: Date.now(), unread_count: 0 },
            emails: [],
            new_count: 0,
          },
        }));
      events.push({ event: 'done', data: { remaining_ids: [] } });
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: events.map(event => `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`).join(''),
      });
    }

    if (url.pathname === '/api/accounts/batch-delete' && request.method() === 'POST') {
      deleteRequest = request.postDataJSON();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, deleted_count: deleteRequest.account_ids.length }),
      });
    }

    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"success":false}' });
  });

  await page.addInitScript(() => localStorage.setItem('cf_outlook_jwt_token', 'mock.jwt.token'));
  await page.goto('/');
  await page.getByRole('button', { name: /账号管理/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(accounts.length);

  await page.getByRole('button', { name: `选择筛选结果 (${accounts.length})` }).click();
  await expect(page.getByTestId('account-bulk-toolbar')).toContainText(`已选 ${accounts.length} 个`);
  await page.getByTestId('check-selected-accounts').click();
  await expect.poll(() => (syncRequest?.account_ids || []).slice().sort())
    .toEqual(accounts.map(account => account.id).sort());
  await expect.poll(() => syncRequest?.retry_dead_ids).toEqual([accounts[1].id]);
  await expect(page.locator('tbody tr').first()).toContainText('正常');

  page.once('dialog', dialog => dialog.accept());
  await page.getByTestId('delete-selected-accounts').click();
  await expect.poll(() => (deleteRequest?.account_ids || []).slice().sort())
    .toEqual(accounts.map(account => account.id).sort());
  await expect(page.locator('tbody tr')).toHaveCount(0);
});
