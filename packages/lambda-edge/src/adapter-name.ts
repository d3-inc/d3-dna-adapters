import { adapterNameOf } from '@d3-inc/d3-dna-protocol';

// Defined by tsup at pack time.
declare const __DNA_ADAPTER_VERSION__: string | undefined;

/** A customer bundles this package themselves, so a build with no packed version still names its type. */
const UNPACKED_VERSION = '0.0.0';

export const adapterNameFor = (packedVersion: string | undefined) =>
  adapterNameOf('lambda-edge', packedVersion ?? UNPACKED_VERSION);

export const LAMBDA_EDGE_ADAPTER_NAME = adapterNameFor(
  typeof __DNA_ADAPTER_VERSION__ === 'string' ? __DNA_ADAPTER_VERSION__ : undefined
);
