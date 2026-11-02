import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MatrixSync, { wideProblems } from './pages/MatrixSync';

const INTEGRATIONS = {
  jira: { configured: false, lastPoll: null },
  google: { configured: false, oauthClient: false },
  microsoft: { configured: false },
};

const GCLOUD = {
  allowed: true,
  version: 'Google Cloud SDK 500.0.0',
  savedLogin: false,
  command: 'gcloud auth application-default login --scopes=…',
  login: { state: 'idle', message: null, authUrl: null, startedAt: null, needsClient: false },
};

const MATRIX_TAB = {
  name: 'Object Matrix',
  headers: ['Object', 'Sales_Base', 'Sales_Manager_Plus'],
  rowCount: 2,
  sample: [
    ['Account', 'CRE', 'CRED'],
    ['Contact', 'R', ''],
  ],
  detected: null,
  wide: { accessType: 'object_permissions', itemColumn: 'Object', subjectColumns: ['Sales_Base', 'Sales_Manager_Plus'] },
};

const PREVIEW = { sourceKind: 'upload_xlsx', sourceRef: 'upl_1', title: 'Sales matrix.xlsx', sheets: [MATRIX_TAB] };

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('Security Matrix Sync', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('lists wide-matrix mapping problems', () => {
    const base = { accessType: 'object_permissions', subjectType: 'permission_set' as const, itemColumn: 'Object', objectColumn: '', subjectColumns: ['Sales_Base'] };
    expect(wideProblems(MATRIX_TAB, base)).toEqual([]);
    expect(wideProblems(MATRIX_TAB, { ...base, accessType: '' })).toEqual(['Choose what the matrix lists']);
    expect(wideProblems(MATRIX_TAB, { ...base, subjectColumns: [] })).toContain('Choose at least one subject column');
    expect(wideProblems(MATRIX_TAB, { ...base, subjectColumns: ['Object'] })).toContain('The item and object columns cannot also be subject columns');
    expect(wideProblems(MATRIX_TAB, { ...base, accessType: 'assignments', subjectType: 'profile' })).toEqual([expect.stringMatching(/cannot be checked for a profile$/)]);
    expect(wideProblems(MATRIX_TAB, { ...base, itemColumn: 'Gone' })).toContain('Column "Gone" is not in the sheet');
  });

  it('signs in to Google through gcloud and shows who is signed in', async () => {
    let login: Record<string, unknown> = { state: 'idle', message: null, authUrl: null, startedAt: null };
    let google: Record<string, unknown> = { configured: false, oauthClient: true };
    let polls = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === '/api/integrations') return json({ ...INTEGRATIONS, google });
        if (url.startsWith('/api/integrations/google/gcloud-login')) {
          login = { state: 'waiting', message: 'Finish signing in to Google in the browser window that opened.', authUrl: 'https://accounts.google.com/o/oauth2/auth?x=1', startedAt: 'now' };
          return json({ login, google });
        }
        if (url.startsWith('/api/integrations/google/gcloud')) {
          if (login.state === 'waiting' && ++polls > 1) {
            login = { ...login, state: 'completed', message: 'Signed in to Google as dana.dev@acme.test.', authUrl: null };
            google = { configured: true, oauthClient: false, mode: 'user', account: 'dana.dev@acme.test', quotaProject: null, via: 'gcloud' };
          }
          return json({ ...GCLOUD, login });
        }
        if (url === '/api/matrix/links' || url.startsWith('/api/matrix/syncs')) return json([]);
        return json({});
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/matrix']}>
          <MatrixSync />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Google Cloud SDK 500.0.0 found on this computer.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Google quota project'), { target: { value: 'team-sheets-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    expect(await screen.findByRole('link', { name: 'Open the Google sign-in page' })).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Waiting for sign-in…' }) as HTMLButtonElement).disabled).toBe(true);
    const body = JSON.parse(String(calls.find((c) => c.url === '/api/integrations/google/gcloud-login')!.init?.body));
    expect(body).toEqual({ useExisting: false, quotaProject: 'team-sheets-01' });

    expect(await screen.findByText('dana.dev@acme.test', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('only saves a link once the matrix is mapped and an org is chosen', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === '/api/integrations') return json(INTEGRATIONS);
        if (url.startsWith('/api/integrations/google/gcloud')) return json(GCLOUD);
        if (url === '/api/matrix/links') return json(init?.method === 'POST' ? { id: 'mxl_1' } : []);
        if (url.startsWith('/api/matrix/syncs')) return json([]);
        const path = String(url);
        if (path === '/api/environments') return json([{ id: 'env_1', alias: 'uat', label: 'Sandbox', org_name: 'Acme UAT' }]);
        if (path.includes('/apps/') && path.endsWith('/scope')) {
          return json({
            app: { definitionId: '06m000000000001AAA', applicationId: '02u000000000001AAA', developerName: 'Sales_Console', label: 'Sales Console', namespacePrefix: null, uiType: 'Lightning' },
            tabs: [{ tabDefinitionId: '01r1', name: 'standard-Account', label: 'Accounts', sobjectName: 'Account', mapped: true }],
            objectApiNames: ['Account'],
            tabNames: ['standard-Account'],
            unmappedTabs: [],
            visibilityCount: 2,
            visibilityError: null,
          });
        }
        if (path.endsWith('/apps')) {
          return json({ apps: [{ definitionId: '06m000000000001AAA', applicationId: '02u000000000001AAA', developerName: 'Sales_Console', label: 'Sales Console', namespacePrefix: null, uiType: 'Lightning' }] });
        }
        if (url === '/api/runs') return json([]);
        if (url === '/api/matrix/preview/upload') return json(PREVIEW);
        return json({});
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/matrix']}>
          <MatrixSync />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'New link' }));
    const file = new File(['x'], 'Sales matrix.xlsx');
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [file] } });
    await screen.findByText('Detected: Object permissions matrix');
    expect((screen.getByLabelText('Layout for Object Matrix') as HTMLSelectElement).value).toBe('wide');
    expect((screen.getByLabelText('Link name') as HTMLInputElement).value).toBe('Sales matrix');
    expect((screen.getByLabelText('Trigger status') as HTMLInputElement).value).toBe('Ready for QA');

    const save = screen.getByRole('button', { name: 'Save link' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Matrix subject type for Object Matrix'), { target: { value: 'permission_set' } });
    fireEvent.click(screen.getByLabelText('Subject column Sales_Base'));
    fireEvent.click(screen.getByLabelText('Subject column Sales_Manager_Plus'));
    expect(screen.getByText(/Choose at least one subject column/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Subject column Sales_Base'));
    await waitFor(() => expect(screen.getByLabelText('Org connection').querySelectorAll('option')).toHaveLength(2));
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Org connection'), { target: { value: 'env_1' } });
    fireEvent.click(screen.getByLabelText('Limit to an app'));
    await waitFor(() => expect(screen.getByLabelText('App').querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('App'), { target: { value: '06m000000000001AAA' } });
    await waitFor(() => expect(document.body.textContent ?? '').toMatch(/1 object\(s\) from 1 tab\(s\)/));
    fireEvent.change(screen.getByLabelText('Allowed movers'), { target: { value: 'dev@acme.test; architect@acme.test' } });
    expect(save.disabled).toBe(false);

    fireEvent.click(save);
    await waitFor(() => expect(calls.some((c) => c.url === '/api/matrix/links' && c.init?.method === 'POST')).toBe(true));
    const body = JSON.parse(String(calls.find((c) => c.url === '/api/matrix/links' && c.init?.method === 'POST')!.init?.body));
    expect(body).toMatchObject({
      name: 'Sales matrix',
      sourceKind: 'upload_xlsx',
      sourceRef: 'upl_1',
      environmentId: 'env_1',
      scopeFromRunId: null,
      app: { definitionId: '06m000000000001AAA', developerName: 'Sales_Console', label: 'Sales Console', objectApiNames: ['Account'], tabNames: ['standard-Account'] },
      triggerStatus: 'Ready for QA',
      allowedMovers: ['dev@acme.test', 'architect@acme.test'],
      sheets: [{ layout: 'wide', sheetName: 'Object Matrix', include: true, accessType: 'object_permissions', subjectType: 'permission_set', itemColumn: 'Object', subjectColumns: ['Sales_Base'] }],
    });
  });

  it('warns when the chosen org does not match the sheet and still allows saving', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/integrations') return json(INTEGRATIONS);
        if (url.startsWith('/api/integrations/google/gcloud')) return json(GCLOUD);
        if (url === '/api/matrix/links') return json(init?.method === 'POST' ? { id: 'mxl_1' } : []);
        if (url.startsWith('/api/matrix/syncs')) return json([]);
        if (url === '/api/environments') return json([{ id: 'env_1', alias: 'uat', label: 'Sandbox', org_name: 'Acme UAT', verified_org_id: '00D000000000001AAA' }]);
        if (url === '/api/runs') return json([]);
        if (url === '/api/matrix/preview/upload') {
          return json({ ...PREVIEW, sheetOrg: { orgIds: ['00D000000000999AAA'], orgNames: ['Other Company UAT'] } });
        }
        return json({});
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/matrix']}>
          <MatrixSync />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'New link' }));
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [new File(['x'], 'Sales matrix.xlsx')] } });
    await screen.findByText('Detected: Object permissions matrix');
    fireEvent.change(screen.getByLabelText('Matrix subject type for Object Matrix'), { target: { value: 'permission_set' } });
    fireEvent.click(screen.getByLabelText('Subject column Sales_Base'));
    await waitFor(() => expect(screen.getByLabelText('Org connection').querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Org connection'), { target: { value: 'env_1' } });
    expect(await screen.findByText(/Results may be affected because the org and the sheet are different/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save link' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
