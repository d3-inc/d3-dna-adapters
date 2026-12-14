export const EXAMPLE_CHECK_BODY =
  '{"domain":"example.com","host":"example.com","checkedAt":"2026-12-14T14:05:54.377Z","cached":false,"readiness":{"ready":false,"passed":3,"score":80,"checks":[{"id":"rules","state":"pass","reason":null},{"id":"reach","state":"pass","reason":null},{"id":"find","state":"fail","reason":"no_sitemap"},{"id":"read","state":"pass","reason":null}],"earnHints":[]},"result":{"version":1,"host":"example.com","finalHost":"example.com","checkedAt":"2026-12-14T14:05:54.377Z","reach":{"result":"allowed","signed":{"status":200,"dnaAnswer":null,"finalHopSigned":true,"timedOut":false},"plain":{"status":200,"timedOut":false}},"rules":{"robots":{"outcome":"no_file","status":404,"host":"example.com","bots":[]},"contentSignals":[],"xRobotsTag":[],"metaRobots":[]},"find":{"sitemap":{"url":"https://example.com/sitemap.xml","status":404,"sampledLinks":0,"unansweredLinks":0,"brokenLinks":[]},"llmsTxt":{"status":404,"contentType":"text/html; charset=utf-8"}},"read":{"title":"Example Domain","text":"readable","jsonLdTypes":[]}}}';

interface EditableLink {
  path: string;
  status: number | null;
}

interface EditableBody {
  domain: string;
  cached: boolean;
  readiness: {
    ready: boolean;
    score: number | null;
    checks: {
      id: string;
      state: string;
      reason: string | null;
      blockedAgents?: string[];
      fixes?: string[];
    }[];
  };
  result: {
    find: {
      sitemap: { url: string; status: number | null; brokenLinks: EditableLink[] };
      llmsTxt: { status: number | null };
    };
  };
}

export function exampleCheckBody(change: (body: EditableBody) => void = () => {}): string {
  const body = JSON.parse(EXAMPLE_CHECK_BODY) as EditableBody;
  change(body);
  return JSON.stringify(body);
}

export const apiErrorBody = (code: string, message: string) => JSON.stringify({ error: { code, message } });
