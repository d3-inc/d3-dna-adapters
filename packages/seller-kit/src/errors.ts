export class DnaAuthError extends Error {
  readonly status = 401 as const;
}

export class DnaKeysUnavailableError extends Error {
  readonly status = 503 as const;
}
