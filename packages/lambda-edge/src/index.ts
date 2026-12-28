import { configureEdgeLogging } from '@d3-inc/d3-dna-protocol';

// Lambda entrypoint: configure at module load so the fail-open path is not silent in CloudWatch.
configureEdgeLogging();

export { configureEdgeLogging };
export { createViewerRequestHandler } from './viewer-request';
export type { ViewerRequestDeps } from './viewer-request';
export { createViewerResponseHandler } from './viewer-response';
export { warmUp } from './warm-up';
export type { WarmUpDeps } from './warm-up';
export { DEFAULT_LAMBDA_EDGE_TIMEOUT_MS } from './config';
export type { LambdaEdgeConfig } from './config';
