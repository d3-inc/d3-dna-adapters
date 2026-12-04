import adapter from '../../packages/cloudflare-adapter/src/index.ts';
import { withTemplateTimeout } from './template-timeout.ts';

// The default export alone: the adapter's `withD3Edge` wraps a Worker this file does not have.
export default {
  fetch: (request, env, ctx) => adapter.fetch(request, withTemplateTimeout(env), ctx),
} satisfies typeof adapter;
