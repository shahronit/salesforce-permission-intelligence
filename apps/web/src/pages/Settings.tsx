import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { Card, PageHeader } from '../components';

export default function Settings() {
  const q = useQuery({ queryKey: ['health'], queryFn: () => api<any>('/api/health') });
  return (
    <>
      <PageHeader title="Settings" subtitle="Local application configuration. Salesforce credentials are never stored in the browser." />
      <Card className="space-y-2 text-sm">
        <p>Bind address: 127.0.0.1</p>
        <p>Fixture gateway: {String(q.data?.fixture ?? false)}</p>
        <p>Report files are stored under the local data directory and served only through authenticated file routes.</p>
        <p>Salesforce DX MCP (@salesforce/mcp) reaches end of life on 2 November 2026. The API adapter can take over every category when MCP is removed.</p>
      </Card>
    </>
  );
}
