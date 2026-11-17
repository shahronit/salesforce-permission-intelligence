import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MatrixSync, { blockProblems, sheetMappable, wideProblems } from './pages/MatrixSync';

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

const READ_ME = { name: 'Read Me', headers: ['Notes'], rowCount: 1, sample: [['Security matrix notes']], detected: null };

const BLOCK_TAB = {
  name: 'Object Level Access',
  headers: ['Object', 'C', 'R', 'U', 'D'],
  rowCount: 8,
  sample: [['Account', 'Y', 'Y', 'Y', 'N']],
  detected: null,
  wide: null,
  blocks: {
    headingRow: 4,
    blockCount: 2,
    hasApiColumn: true,
    labelRows: [
      { row: 1, label: 'Persona', subjectType: 'persona', sample: ['Sales Rep'] },
      { row: 2, label: 'Profile', subjectType: 'profile', sample: ['Sales User'] },
    ],
    suggestion: { subjectRow: 1, subjectType: 'persona' },
    items: [{ name: 'Account', api: 'Account' }],
  },
};

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function stubMatrixFetch(preview: unknown, extra?: (url: string, init?: RequestInit) => Response | void) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const extraRes = extra?.(url, init);
      if (extraRes) return extraRes;
      if (url === '/api/integrations') return json(INTEGRATIONS);
      if (url.startsWith('/api/integrations/google/gcloud')) return json(GCLOUD);
      if (url === '/api/matrix/links') return json(init?.method === 'POST' ? { id: 'mxl_1' } : []);
      if (url.startsWith('/api/matrix/syncs')) return json([]);
      if (url === '/api/environments') return json([{ id: 'env_1', alias: 'uat', label: 'Sandbox', org_name: 'Acme UAT' }]);
      if (url === '/api/runs') return json([]);
      if (url === '/api/matrix/preview/upload') return json(preview);
      return json({});
    }),
  );
  return calls;
}

function renderMatrix() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/matrix']}>
        <MatrixSync />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Update your matrix', () => {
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

  it('treats detected list, wide, and object-level block tabs as mappable', () => {
    expect(sheetMappable(MATRIX_TAB)).toBe(true);
    expect(sheetMappable(BLOCK_TAB)).toBe(true);
    expect(sheetMappable(READ_ME)).toBe(false);
    expect(blockProblems(BLOCK_TAB, { subjectType: 'persona', subjectRow: 1, addMissingRows: true })).toEqual([]);
    expect(blockProblems(READ_ME, { subjectType: 'profile', subjectRow: 1, addMissingRows: true })).toEqual([
      'No row of C, R, U, D column headings was found',
    ]);
    expect(blockProblems(BLOCK_TAB, { subjectType: 'persona', subjectRow: 4, addMissingRows: true })).toContain(
      'Row 4 is not above the C, R, U, D headings (row 4)',
    );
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

    fireEvent.click(await screen.findByRole('button', { name: 'Add a matrix' }));
    const file = new File(['x'], 'Sales matrix.xlsx');
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [file] } });
    await screen.findByLabelText('This tab is Object Matrix');
    expect((screen.getByLabelText('This tab is Object Matrix') as HTMLSelectElement).value).toBe('object_level_access');
    expect(screen.getByText(/Reading the whole matrix: Sales_Base, Sales_Manager_Plus/)).toBeTruthy();
    expect((screen.getByLabelText('Link name') as HTMLInputElement).value).toBe('Sales matrix');
    expect((screen.getByLabelText('Trigger status') as HTMLInputElement).value).toBe('Ready for QA');
    expect(screen.getByLabelText('Create Profiles tab')).toBeTruthy();
    expect(screen.getByLabelText('Create Permission Sets tab')).toBeTruthy();
    expect((screen.getByLabelText('Add missing object rows from the org') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText('Create Profiles tab'));

    const save = screen.getByRole('button', { name: 'Save link' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Subject type for Object Matrix'), { target: { value: 'permission_set' } });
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
      addMissingRows: false,
      addMissingTabs: ['profiles'],
      sheets: [{ layout: 'wide', sheetName: 'Object Matrix', include: true, accessType: 'object_permissions', subjectType: 'permission_set', itemColumn: 'Object', subjectColumns: ['Sales_Base', 'Sales_Manager_Plus'] }],
    });
  });

  it('maps all mappable tabs by default and can switch to one tab', async () => {
    stubMatrixFetch({ ...PREVIEW, title: 'Sales matrix.xlsx', sheets: [MATRIX_TAB, READ_ME] });
    renderMatrix();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a matrix' }));
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [new File(['x'], 'Sales matrix.xlsx')] } });
    await screen.findByLabelText('This tab is Object Matrix');
    expect((screen.getByLabelText('Map all tabs') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/1 of 2 selected/)).toBeTruthy();
    expect((screen.getByLabelText('Map tab Object Matrix') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Map tab Read Me') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('This tab is Read Me') as HTMLSelectElement).value).toBe('');
    expect(screen.getByText(/Not mapped. This tab is copied as it is/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('This tab is Read Me'), { target: { value: 'user_role' } });
    expect((screen.getByLabelText('Map tab Read Me') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/2 of 2 selected/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Map one tab'));
    fireEvent.change(screen.getByLabelText('Tab to map'), { target: { value: '1' } });
    expect(screen.getByLabelText('This tab is Read Me')).toBeTruthy();
    expect(screen.queryByLabelText('This tab is Object Matrix')).toBeNull();
    expect(screen.getByText(/1 of 2 selected/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save link' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('warns that a CSV is a single tab', async () => {
    stubMatrixFetch({ sourceKind: 'upload_csv', sourceRef: 'upl_csv', title: 'CRM Grooming.xlsx - Object Level Access.csv', sheets: [MATRIX_TAB] });
    renderMatrix();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a matrix' }));
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [new File(['x'], 'CRM Grooming.xlsx - Object Level Access.csv')] } });
    expect(await screen.findByText(/CSV, so the updated copy stays a CSV/)).toBeTruthy();
  });

  it('includes a detected object-level access tab as blocks and saves Y/N column mapping', async () => {
    const calls = stubMatrixFetch({ sourceKind: 'upload_xlsx', sourceRef: 'upl_2', title: 'grooming.xlsx', sheets: [BLOCK_TAB] });
    renderMatrix();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a matrix' }));
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [new File(['x'], 'grooming.xlsx')] } });
    await screen.findByLabelText('This tab is Object Level Access');
    expect((screen.getByLabelText('This tab is Object Level Access') as HTMLSelectElement).value).toBe('personas');
    expect(screen.getByText(/Each subject is a persona/)).toBeTruthy();
    expect(screen.getByText(/Reading the whole matrix: 2 subject block\(s\)/)).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText('Org connection').querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Org connection'), { target: { value: 'env_1' } });
    expect((screen.getByRole('button', { name: 'Save link' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save link' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/matrix/links' && c.init?.method === 'POST')).toBe(true));
    const body = JSON.parse(String(calls.find((c) => c.url === '/api/matrix/links' && c.init?.method === 'POST')!.init?.body));
    expect(body.sheets).toEqual([
      {
        layout: 'blocks',
        sheetName: 'Object Level Access',
        include: true,
        subjectType: 'persona',
        subjectRow: 1,
        addMissingRows: false,
        rowMap: {},
      },
    ]);
  });

  it('limits mapping to the persona when a persona extraction run is selected', async () => {
    const PERSONA_TAB = {
      ...MATRIX_TAB,
      name: 'Personas',
      headers: ['Object', 'Sales Rep', 'Sales Manager'],
      sample: [
        ['Account', 'CRE', 'CRED'],
        ['Contact', 'R', ''],
      ],
      wide: { accessType: 'object_permissions', itemColumn: 'Object', subjectColumns: ['Sales Rep', 'Sales Manager'] },
    };
    stubMatrixFetch({ sourceKind: 'upload_xlsx', sourceRef: 'upl_p', title: 'personas.xlsx', sheets: [PERSONA_TAB] }, (url) => {
      if (url === '/api/runs') {
        return json([
          {
            id: 'run_p',
            name: 'User persona - Sales Rep',
            status: 'Completed',
            environment_id: 'env_1',
            environment_alias: 'uat',
            started_at: '2026-10-01T10:00:00Z',
            created_at: '2026-10-01T10:00:00Z',
          },
        ]);
      }
    });
    renderMatrix();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a matrix' }));
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [new File(['x'], 'personas.xlsx')] } });
    await screen.findByLabelText('This tab is Personas');
    fireEvent.change(screen.getByLabelText('This tab is Personas'), { target: { value: 'personas' } });
    expect(screen.getByText(/Reading the whole matrix: Sales Rep, Sales Manager/)).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText('Org connection').querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Org connection'), { target: { value: 'env_1' } });
    fireEvent.change(screen.getByLabelText('Extraction scope'), { target: { value: 'run_p' } });
    expect(screen.getAllByText(/This extraction is for persona "Sales Rep"/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Checking only Sales Rep \(persona Sales Rep\)/)).toBeTruthy();
    expect(screen.getByText(/Left unchanged: Sales Manager/)).toBeTruthy();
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

    fireEvent.click(await screen.findByRole('button', { name: 'Add a matrix' }));
    fireEvent.change(screen.getByLabelText('Upload matrix file'), { target: { files: [new File(['x'], 'Sales matrix.xlsx')] } });
    await screen.findByLabelText('This tab is Object Matrix');
    fireEvent.change(screen.getByLabelText('Subject type for Object Matrix'), { target: { value: 'permission_set' } });
    await waitFor(() => expect(screen.getByLabelText('Org connection').querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Org connection'), { target: { value: 'env_1' } });
    expect(await screen.findByText(/Results may be affected because the org and the sheet are different/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save link' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens an existing link for editing and saves changes with PUT', async () => {
    const saved = {
      id: 'mxl_edit',
      name: 'Sales matrix',
      sourceKind: 'upload_xlsx',
      sourceRef: 'upl_1',
      sourceTitle: 'Sales matrix.xlsx',
      environmentId: 'env_1',
      environmentAlias: 'uat',
      environmentLabel: 'Sandbox',
      scopeFromRunId: null,
      scopeSummary: 'Whole org',
      app: null,
      addMissingRows: false,
      addMissingTabs: ['profiles'],
      sheets: [
        {
          layout: 'wide',
          sheetName: 'Object Matrix',
          include: true,
          accessType: 'object_permissions',
          subjectType: 'permission_set',
          itemColumn: 'Object',
          subjectColumns: ['Sales_Base', 'Sales_Manager_Plus'],
          addMissingRows: false,
        },
      ],
      jiraJql: 'project = SEC',
      triggerStatus: 'Ready for QA',
      allowedMovers: ['dev@acme.test'],
      commentOnTicket: false,
      enabled: true,
      lastSyncedAt: null,
      orgWarning: null,
    };
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === '/api/integrations') return json(INTEGRATIONS);
        if (url.startsWith('/api/integrations/google/gcloud')) return json(GCLOUD);
        if (url === '/api/matrix/links') return json([saved]);
        if (url === '/api/matrix/links/mxl_edit/source') return json(PREVIEW);
        if (url === '/api/matrix/links/mxl_edit' && init?.method === 'PUT') return json({ ...saved, name: 'Sales matrix v2' });
        if (url.startsWith('/api/matrix/syncs')) return json([]);
        if (url === '/api/environments') return json([{ id: 'env_1', alias: 'uat', label: 'Sandbox', org_name: 'Acme UAT' }]);
        if (url === '/api/runs') return json([]);
        return json({});
      }),
    );
    renderMatrix();
    expect(await screen.findByText('Sales matrix')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sales matrix' }));
    expect(await screen.findByRole('heading', { name: 'Edit matrix link' })).toBeTruthy();
    await screen.findByLabelText('This tab is Object Matrix');
    expect((screen.getByLabelText('Link name') as HTMLInputElement).value).toBe('Sales matrix');
    expect((screen.getByLabelText('Jira filter') as HTMLInputElement).value).toBe('project = SEC');
    expect((screen.getByLabelText('Create Profiles tab') as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect((screen.getByLabelText('Org connection') as HTMLSelectElement).value).toBe('env_1'));
    expect((screen.getByLabelText('Subject type for Object Matrix') as HTMLSelectElement).value).toBe('permission_set');
    fireEvent.change(screen.getByLabelText('Link name'), { target: { value: 'Sales matrix v2' } });
    const save = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(calls.some((c) => c.url === '/api/matrix/links/mxl_edit' && c.init?.method === 'PUT')).toBe(true));
    const body = JSON.parse(String(calls.find((c) => c.url === '/api/matrix/links/mxl_edit' && c.init?.method === 'PUT')!.init?.body));
    expect(body).toMatchObject({
      name: 'Sales matrix v2',
      sourceKind: 'upload_xlsx',
      sourceRef: 'upl_1',
      environmentId: 'env_1',
      addMissingTabs: ['profiles'],
      enabled: true,
    });
  });
});
