const FORCE_COLOR_ON = new Set(['', '1', '2', '3', 'true']);

export function useColour(stdoutIsTTY: boolean, env: Readonly<Record<string, string | undefined>>): boolean {
  if (env.FORCE_COLOR !== undefined) return FORCE_COLOR_ON.has(env.FORCE_COLOR);

  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;

  return stdoutIsTTY;
}

export const ANSI = { bold: 1, red: 31, green: 32, yellow: 33 } as const;

export type Paint = (text: string, style: keyof typeof ANSI) => string;

export const paintWith =
  (colour: boolean): Paint =>
  (text, style) =>
    colour ? `\u001b[${ANSI[style]}m${text}\u001b[0m` : text;
