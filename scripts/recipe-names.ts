// Node-run (`check-recipe-versions.ts`): `adapter-name.ts` imports nothing, so
// Node loads it from source.
import { compareAdapterVersions, parseAdapterName } from '../packages/protocol/src/adapter/adapter-name.ts';

/**
 * Each recipe that names itself in `dna-adapter`: every file its install is
 * made of, the file and pattern that hold the literal, and what it must name.
 */
export const RECIPES = [
  {
    // The pasted artifact is listed too: it is rebuilt from packages/protocol,
    // so a protocol change that reaches a customer's paste raises the version
    // like an edit to the source does.
    files: [
      'cloudflare-snippet/src/snippet.ts',
      'cloudflare-snippet/src/config.js',
      'cloudflare-snippet/snippet.js',
    ],
    literalFile: 'cloudflare-snippet/src/snippet.ts',
    type: 'snippet',
    endpoint: 'decision',
    literal: /const DNA_ADAPTER = '([^']+)';/g,
  },
  {
    files: [
      'openresty/dna.lua',
      'openresty/dna_access.lua',
      'openresty/dna.main.conf',
      'openresty/dna.server.conf',
    ],
    literalFile: 'openresty/dna.lua',
    type: 'openresty',
    endpoint: 'decision',
    literal: /local DNA_ADAPTER = "([^"]+)"/g,
  },
  {
    files: [
      'wordpress/d3-dna/d3-dna.php',
      'wordpress/d3-dna/boot.php',
      'wordpress/d3-dna/uninstall.php',
      'wordpress/d3-dna/assets/agent-payments.css',
      'wordpress/d3-dna/assets/agent-payments.js',
      'wordpress/d3-dna/src/Protocol.php',
      'wordpress/d3-dna/src/Runtime.php',
      'wordpress/d3-dna/src/Plan.php',
      'wordpress/d3-dna/src/RequestSteps.php',
      'wordpress/d3-dna/src/ResponseSteps.php',
      'wordpress/d3-dna/src/HtmlInserter.php',
      'wordpress/d3-dna/src/Relay.php',
      'wordpress/d3-dna/src/ShopPolicy.php',
      'wordpress/d3-dna/src/InputStream.php',
      'wordpress/d3-dna/src/Memory.php',
      'wordpress/d3-dna/src/Admin.php',
      'wordpress/d3-dna/src/Settings.php',
      'wordpress/d3-dna/src/WooCommerce.php',
      'wordpress/d3-dna/src/WooCommerce/AdminHtml.php',
      'wordpress/d3-dna/src/WooCommerce/AgentAddress.php',
      'wordpress/d3-dna/src/WooCommerce/AgentDownloads.php',
      'wordpress/d3-dna/src/WooCommerce/AgentHint.php',
      'wordpress/d3-dna/src/WooCommerce/AgentPaymentsNotices.php',
      'wordpress/d3-dna/src/WooCommerce/AgentPaymentsPage.php',
      'wordpress/d3-dna/src/WooCommerce/AgentPaymentsTable.php',
      'wordpress/d3-dna/src/WooCommerce/CheckoutTest.php',
      'wordpress/d3-dna/src/WooCommerce/Connect.php',
      'wordpress/d3-dna/src/WooCommerce/CutShort.php',
      'wordpress/d3-dna/src/WooCommerce/HowToBuy.php',
      'wordpress/d3-dna/src/WooCommerce/NewKey.php',
      'wordpress/d3-dna/src/WooCommerce/PayLink.php',
      'wordpress/d3-dna/src/WooCommerce/PaySession.php',
      'wordpress/d3-dna/src/WooCommerce/PaymentsEntry.php',
      'wordpress/d3-dna/src/WooCommerce/SellerRoutes.php',
      'wordpress/d3-dna/src/WooCommerce/SetupReminder.php',
      'wordpress/d3-dna/src/WooCommerce/SetupWatch.php',
      'wordpress/d3-dna/src/WooCommerce/ShopMessages.php',
      'wordpress/d3-dna/src/WooCommerce/ShopSetup.php',
      'wordpress/d3-dna/src/WooCommerce/SiteApi.php',
      'wordpress/d3-dna/src/WooCommerce/SiteStatus.php',
      'wordpress/d3-dna/src/WooCommerce/Stamp.php',
    ],
    literalFile: 'wordpress/d3-dna/src/Runtime.php',
    type: 'wordpress',
    endpoint: 'decision',
    literal: /const DNA_ADAPTER = '([^']+)';/g,
  },
  {
    // Every file the module builds from, its dependencies included; the tests are left out.
    files: [
      'caddy-module/answers.go',
      'caddy-module/credentials.go',
      'caddy-module/decision.go',
      'caddy-module/forward.go',
      'caddy-module/handler.go',
      'caddy-module/heldvalues.go',
      'caddy-module/htmlinsert.go',
      'caddy-module/htmlscanner.go',
      'caddy-module/htmltag.go',
      'caddy-module/jsonvalue.go',
      'caddy-module/linkrel.go',
      'caddy-module/match.go',
      'caddy-module/module.go',
      'caddy-module/names.go',
      'caddy-module/payload.go',
      'caddy-module/plan.go',
      'caddy-module/profile.go',
      'caddy-module/profile_store.go',
      'caddy-module/relay.go',
      'caddy-module/relaytarget.go',
      'caddy-module/requestbody.go',
      'caddy-module/requeststeps.go',
      'caddy-module/responsesteps.go',
      'caddy-module/sampling.go',
      'caddy-module/sendbody.go',
      'caddy-module/go.mod',
      'caddy-module/go.sum',
    ],
    literalFile: 'caddy-module/module.go',
    type: 'caddy-module',
    endpoint: 'decision',
    literal: /adapterName\s+= "([^"]+)"/g,
  },
  {
    files: ['caddy/dna.caddy'],
    literalFile: 'caddy/dna.caddy',
    type: 'caddy',
    endpoint: 'forward-auth',
    literal: /header_up dna-adapter (\S+)/g,
  },
  {
    files: ['nginx-auth-request/d3-edge.conf'],
    literalFile: 'nginx-auth-request/d3-edge.conf',
    type: 'nginx',
    endpoint: 'forward-auth',
    literal: /proxy_set_header dna-adapter "([^"]+)";/g,
  },
] as const;

export type Recipe = (typeof RECIPES)[number];

/** Every `dna-adapter` literal in a recipe's source; exactly one is right. */
export function recipeLiterals(source: string, recipe: Recipe): string[] {
  return [...source.matchAll(recipe.literal)].map((match) => match[1]);
}

/**
 * One recipe on the base and on the change. `changed` is whether any of its
 * files differ; `before` is its literal file on the base, null for a new recipe.
 */
export interface RecipeChange {
  recipe: Recipe;
  changed: boolean;
  before: string | null;
  after: string;
}

/**
 * A recipe that names no single build, or whose files changed without its
 * version going up: the worker would read the new build by an old one's row.
 */
export function recipeVersionProblems(changes: readonly RecipeChange[]): string[] {
  const problems: string[] = [];
  for (const { recipe, changed, before, after } of changes) {
    const now = recipeLiterals(after, recipe);
    if (now.length !== 1) {
      problems.push(`${recipe.literalFile}: ${now.length} dna-adapter literals, not one`);
      continue;
    }

    const was = before === null ? [] : recipeLiterals(before, recipe);
    if (!changed || was.length !== 1) continue;

    const [current, previous] = [parseAdapterName(now[0]), parseAdapterName(was[0])];
    if (
      current === null ||
      previous === null ||
      compareAdapterVersions(current.version, previous.version) <= 0
    ) {
      problems.push(`${recipe.literalFile}: changed, but names ${now[0]} (was ${was[0]}); raise its version`);
    }
  }

  return problems;
}
