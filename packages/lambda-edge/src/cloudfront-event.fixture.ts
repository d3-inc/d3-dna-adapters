import type {
  CloudFrontHeaders,
  CloudFrontRequest,
  CloudFrontRequestEvent,
  CloudFrontResponseEvent,
} from 'aws-lambda';

export interface RequestShape {
  method?: string;
  uri?: string;
  querystring?: string;
  headers?: Record<string, string | string[]>;
  body?: CloudFrontRequest['body'];
  clientIp?: string;
}

export function cloudFrontHeaders(headers: Record<string, string | string[]>): CloudFrontHeaders {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name.toLowerCase(),
      [value].flat().map((entry) => ({ key: name, value: entry })),
    ])
  );
}

export function cloudFrontRequest(shape: RequestShape = {}): CloudFrontRequest {
  return {
    clientIp: shape.clientIp ?? '203.0.113.7',
    method: shape.method ?? 'GET',
    uri: shape.uri ?? '/',
    querystring: shape.querystring ?? '',
    headers: cloudFrontHeaders({ Host: 'site.example', ...shape.headers }),
    ...(shape.body === undefined ? {} : { body: shape.body }),
  };
}

const config = {
  distributionDomainName: 'd111111abcdef8.cloudfront.net',
  distributionId: 'EDFDVBD6EXAMPLE',
  requestId: 'cloudfront-request-id',
};

export function viewerRequestEvent(shape: RequestShape = {}): CloudFrontRequestEvent {
  return {
    Records: [
      { cf: { config: { ...config, eventType: 'viewer-request' }, request: cloudFrontRequest(shape) } },
    ],
  };
}

export function viewerResponseEvent(
  requestHeaders: Record<string, string>,
  responseHeaders: Record<string, string> = {}
): CloudFrontResponseEvent {
  return {
    Records: [
      {
        cf: {
          config: { ...config, eventType: 'viewer-response' },
          request: cloudFrontRequest({ headers: requestHeaders }),
          response: { status: '200', statusDescription: 'OK', headers: cloudFrontHeaders(responseHeaders) },
        },
      },
    ],
  };
}
