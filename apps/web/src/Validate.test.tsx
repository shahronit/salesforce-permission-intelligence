import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Validate from './pages/Validate';

const RUNS = [
  {
    id: 'run_1',
    name: 'User persona - Field Technician',
    status: 'Completed',
    environment_alias: 'Prod',
    environment_label: 'Production',
    started_at: '2026-10-01T10:00:00Z',
    created_at: '2026-10-01T10:00:00Z',
  },
];

const UPLOAD = {
  id: 'val_1',
  filename: 'expected.csv',
  sheets: [
    {
      name: 'expected',
      headers: ['Who', 'Object', 'Read'],
      rowCount: 1,
      sample: [['Field Tech', 'Account', 'TRUE']],
      detected: null,
    },
  ],
};

const DETAIL = {
  validation: {
    id: 'val_1',
    run_id: 'run_1',
    name: null,
    source_filename: 'expected.csv',
    status: 'Completed',
    summary: {
      total: 2,
      byResult: { Match: 1, 'Extra in org': 1 },
      byAccessType: [{ accessType: 'object_permissions', label: 'Object permissions', counts: { Match: 1, 'Extra in org': 1 } }],
    },
  },
  run: { name: 'User persona - Field Technician', environment_alias: 'Prod' },
  rows: [
    { seq: 1, source_sheet: 'expected', source_row: 2, subject_type: 'profile', subject: 'Field Tech', access_type: 'object_permissions', item: 'Account', expected: 'Read', actual: 'Read', result: 'Match', explanation: 'The org agrees with the sheet.' },
    { seq: 2, source_sheet: 'expected', source_row: null, subject_type: 'profile', subject: 'Field Tech', access_type: 'object_permissions', item: 'Case', expected: 'Not listed', actual: 'Read, Edit', result: 'Extra in org', explanation: 'The org grants this.' },
  ],
  total: 2,
  page: 1,
  pageSize: 200,
};

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('Validate Against Sheet', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requires a mapping before checking, then shows the results', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === '/api/runs') return json(RUNS);
        if (url.startsWith('/api/validations?runId=')) return json([]);
        if (url.startsWith('/api/validations/upload')) return json(UPLOAD);
        if (url === '/api/validations/val_1/check') return json({ id: 'val_1', summary: DETAIL.validation.summary });
        if (url.startsWith('/api/validations/val_1?')) return json(DETAIL);
        return json({});
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/validate?run=run_1']}>
          <Validate />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/This extraction is for persona "Field Technician"/)).toBeTruthy();
    const file = new File(['Who,Object,Read\nField Tech,Account,TRUE'], 'expected.csv', { type: 'text/csv' });
    fireEvent.change(await screen.findByLabelText('Upload sheet'), { target: { files: [file] } });
    await screen.findByText(/This tab will not be updated until it is mapped/);
    const upload = calls.find((c) => c.url.startsWith('/api/validations/upload'))!;
    expect(upload.url).toContain('runId=run_1');
    expect(new Headers(upload.init?.headers).get('x-spi-filename')).toBe('expected.csv');

    const checkButton = screen.getByRole('button', { name: 'Check access' });
    expect((checkButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Check sheet expected'));
    fireEvent.change(screen.getByLabelText('Access type for expected'), { target: { value: 'object_permissions' } });
    expect(screen.getByText(/Choose what the subject column contains/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Subject type for expected'), { target: { value: 'profile' } });
    expect(screen.getByText(/Map a column to "Profile, permission set, user, or persona"/)).toBeTruthy();
    expect((checkButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('expected: Profile, permission set, user, or persona'), { target: { value: 'Who' } });
    expect(screen.getByText('Ready to check.')).toBeTruthy();
    expect((checkButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(checkButton);
    await waitFor(() => expect(calls.some((c) => c.url === '/api/validations/val_1/check')).toBe(true));
    const body = JSON.parse(String(calls.find((c) => c.url === '/api/validations/val_1/check')!.init?.body));
    expect(body.sheets[0]).toMatchObject({
      include: true,
      accessType: 'object_permissions',
      subjectType: 'profile',
      mapping: { subject: 'Who', object: 'Object', read: 'Read' },
    });

    const results = await screen.findByText('Case');
    const row = results.closest('tr')!;
    expect(within(row).getByText('Extra in org')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Download Excel' }).getAttribute('href')).toBe('/api/validations/val_1/export?format=xlsx');
  });
});
