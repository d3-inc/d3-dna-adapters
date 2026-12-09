import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from 'jose';

export type DnaTokenType = 'dna-quote+jwt' | 'dna-stamp+jwt' | 'dna-status+jwt';

export interface StoredKey {
  kid: string;
  privateJwk: JWK;
  publicJwk: JWK;
}

export interface TestIssuer {
  kid: string;
  jwks: { keys: JWK[] };
  sign(typ: DnaTokenType, claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  stored(): StoredKey;
}

export async function createTestIssuer(from?: StoredKey): Promise<TestIssuer> {
  let stored: StoredKey;
  if (from) {
    stored = from;
  } else {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    stored = {
      kid: `test-${crypto.randomUUID().slice(0, 8)}`,
      privateJwk: await exportJWK(pair.privateKey),
      publicJwk: await exportJWK(pair.publicKey),
    };
  }

  const privateKey = await importJWK(stored.privateJwk, 'EdDSA');
  const { kid } = stored;
  const { kty, crv, x } = stored.publicJwk;

  return {
    kid,
    jwks: { keys: [{ kid, kty, crv, x }] },
    stored: () => stored,
    sign: (typ, claims, header = {}) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'EdDSA', typ, kid, ...header }).sign(privateKey),
  };
}
