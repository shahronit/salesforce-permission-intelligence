import { expect, test } from '@playwright/test';

test('setup, navigate, and start a fixture extraction', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Password').fill('local-operator-pass');
  if (await page.getByLabel('Confirm password').count()) {
    await page.getByLabel('Confirm password').fill('local-operator-pass');
    await page.getByRole('button', { name: 'Create password' }).click();
  } else {
    await page.getByRole('button', { name: 'Sign in' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Home' })).toBeVisible();
  await page.getByRole('link', { name: 'Environment Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Environment Settings' })).toBeVisible();
  await page.getByRole('link', { name: 'New Extraction' }).click();
  await expect(page.getByRole('heading', { name: 'New Extraction' })).toBeVisible();
});
