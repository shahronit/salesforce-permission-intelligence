import { IntegrationError, requestJson } from './http.js';
import type { JiraConfig } from './store.js';

export type JiraTransition = {
  key: string;
  summary: string;
  movedBy: string;
  movedByEmail: string | null;
  movedById: string | null;
  transitionedAt: string;
};

type Author = { displayName?: string; emailAddress?: string; accountId?: string; name?: string };
type History = { created: string; author?: Author; items: Array<{ field: string; toString?: string | null }> };
type Issue = { key: string; fields?: { summary?: string }; changelog?: { histories?: History[]; total?: number; maxResults?: number } };

const quote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Removes a trailing ORDER BY so the filter can be combined with other clauses. */
export function stripOrderBy(jql: string) {
  return jql.replace(/\border\s+by\b[\s\S]*$/i, '').trim();
}

/** Read-only Jira client. The only write is the optional comment, used when a link asks for it. */
export class JiraClient {
  constructor(private cfg: JiraConfig) {}

  private get api() {
    return this.cfg.authType === 'cloud' ? '/rest/api/3' : '/rest/api/2';
  }

  private url(path: string) {
    return `${this.cfg.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  private headers(): Record<string, string> {
    const auth =
      this.cfg.authType === 'cloud'
        ? `Basic ${Buffer.from(`${this.cfg.email}:${this.cfg.token}`).toString('base64')}`
        : `Bearer ${this.cfg.token}`;
    return { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' };
  }

  private get<T>(path: string) {
    return requestJson<T>('Jira', this.url(path), { headers: this.headers() });
  }

  private post<T>(path: string, body: unknown) {
    return requestJson<T>('Jira', this.url(path), { method: 'POST', headers: this.headers(), body: JSON.stringify(body) });
  }

  async testConnection() {
    const me = await this.get<{ displayName?: string; emailAddress?: string; name?: string }>(`${this.api}/myself`);
    return `Connected to Jira as ${me.displayName ?? me.emailAddress ?? me.name ?? 'the saved account'}.`;
  }

  async issueSummary(key: string): Promise<string | null> {
    try {
      const issue = await this.get<Issue>(`${this.api}/issue/${encodeURIComponent(key)}?fields=summary`);
      return issue.fields?.summary ?? null;
    } catch {
      return null;
    }
  }

  private async search(jql: string): Promise<Issue[]> {
    const out: Issue[] = [];
    if (this.cfg.authType === 'cloud') {
      let nextPageToken: string | undefined;
      for (let page = 0; page < 20; page++) {
        const res = await this.post<{ issues?: Issue[]; nextPageToken?: string; isLast?: boolean }>(`${this.api}/search/jql`, {
          jql,
          fields: ['summary'],
          expand: 'changelog',
          maxResults: 50,
          ...(nextPageToken ? { nextPageToken } : {}),
        });
        out.push(...(res.issues ?? []));
        if (res.isLast !== false || !res.nextPageToken) break;
        nextPageToken = res.nextPageToken;
      }
    } else {
      for (let startAt = 0; startAt < 1000; startAt += 50) {
        const res = await this.post<{ issues?: Issue[]; total?: number }>(`${this.api}/search`, {
          jql,
          fields: ['summary'],
          expand: ['changelog'],
          startAt,
          maxResults: 50,
        });
        out.push(...(res.issues ?? []));
        if (!res.issues?.length || startAt + 50 >= (res.total ?? 0)) break;
      }
    }
    return out;
  }

  /** The newest history entries of an issue, for when the search response truncated its changelog. */
  private async latestHistories(key: string): Promise<History[]> {
    if (this.cfg.authType === 'cloud') {
      const first = await this.get<{ total?: number; values?: History[] }>(`${this.api}/issue/${encodeURIComponent(key)}/changelog?maxResults=1`);
      const startAt = Math.max(0, (first.total ?? 0) - 100);
      const res = await this.get<{ values?: History[] }>(`${this.api}/issue/${encodeURIComponent(key)}/changelog?startAt=${startAt}&maxResults=100`);
      return res.values ?? [];
    }
    const issue = await this.get<Issue>(`${this.api}/issue/${encodeURIComponent(key)}?fields=summary&expand=changelog`);
    return issue.changelog?.histories ?? [];
  }

  /**
   * Tickets the filter matches that moved into `status` since `since`. Uses a relative JQL date, so the Jira
   * user's time zone does not matter, and reads the move's author and time from the changelog.
   */
  async findTransitions(filterJql: string, status: string, since: Date): Promise<JiraTransition[]> {
    const minutes = Math.max(1, Math.ceil((Date.now() - since.getTime()) / 60_000));
    const base = stripOrderBy(filterJql);
    const jql = `${base ? `(${base}) AND ` : ''}status CHANGED TO ${quote(status)} AFTER "-${minutes}m"`;
    const issues = await this.search(jql);
    const out: JiraTransition[] = [];
    const want = status.trim().toLowerCase();
    for (const issue of issues) {
      let histories = issue.changelog?.histories ?? [];
      const truncated = (issue.changelog?.total ?? histories.length) > histories.length;
      const pick = (hs: History[]) =>
        hs
          .filter((h) => new Date(h.created).getTime() >= since.getTime())
          .filter((h) => h.items.some((i) => i.field === 'status' && (i.toString ?? '').trim().toLowerCase() === want))
          .sort((a, b) => new Date(b.created).getTime() - new Date(a.created).getTime())[0];
      let hit = pick(histories);
      if (!hit && truncated) {
        histories = await this.latestHistories(issue.key);
        hit = pick(histories);
      }
      if (!hit) continue;
      out.push({
        key: issue.key,
        summary: issue.fields?.summary ?? '',
        movedBy: hit.author?.displayName ?? hit.author?.name ?? 'Unknown',
        movedByEmail: hit.author?.emailAddress ?? null,
        movedById: hit.author?.accountId ?? hit.author?.name ?? null,
        transitionedAt: new Date(hit.created).toISOString(),
      });
    }
    return out;
  }

  async addComment(key: string, text: string) {
    const body =
      this.cfg.authType === 'cloud'
        ? { body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } }
        : { body: text };
    await this.post(`${this.api}/issue/${encodeURIComponent(key)}/comment`, body);
  }
}

export function jiraClient(cfg: JiraConfig | null) {
  if (!cfg) throw new IntegrationError('Connect Jira first (Update your matrix, Apps you connect).', 400);
  return new JiraClient(cfg);
}

/** Allowed-mover check against email, account ID, or display name. An empty list allows anyone. */
export function moverAllowed(t: Pick<JiraTransition, 'movedBy' | 'movedByEmail' | 'movedById'>, allowed: string[]) {
  if (!allowed.length) return true;
  const ids = [t.movedBy, t.movedByEmail, t.movedById].filter(Boolean).map((s) => s!.trim().toLowerCase());
  return allowed.some((a) => ids.includes(a.trim().toLowerCase()));
}
