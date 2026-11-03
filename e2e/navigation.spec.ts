import { expect, test } from '@playwright/test';

test('open home, then follow the tab sequence', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Home' })).toBeVisible();
  await page.getByRole('link', { name: 'Connect Salesforce', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Connect Salesforce' })).toBeVisible();
  await page.getByRole('link', { name: 'Pull permissions', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Pull permissions' })).toBeVisible();
});
