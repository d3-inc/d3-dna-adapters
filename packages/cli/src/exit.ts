export const EXIT_OK = 0;
export const EXIT_BELOW_MIN_SCORE = 1;
export const EXIT_COULD_NOT_JUDGE = 2;

export type ExitCode = typeof EXIT_OK | typeof EXIT_BELOW_MIN_SCORE | typeof EXIT_COULD_NOT_JUDGE;

export function exitCodeFor(score: number | null, minScore: number | null): ExitCode {
  if (minScore === null) return EXIT_OK;

  if (score === null) return EXIT_COULD_NOT_JUDGE;

  return score >= minScore ? EXIT_OK : EXIT_BELOW_MIN_SCORE;
}

export function minScoreMessage(score: number | null, minScore: number | null): string | null {
  if (minScore === null) return null;

  if (score === null) return `no score to hold against --min-score ${minScore}`;

  return score >= minScore ? null : `score ${score} is below --min-score ${minScore}`;
}
