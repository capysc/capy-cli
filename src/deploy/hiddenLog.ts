/** Another program's log, safe to print: only its last lines, no value it was given, and nothing that could steer a terminal. */
const LINES = 30;
const LONGEST_LINE = 500;
/** Hiding something this short would blank out ordinary words, and hides nothing. */
const SHORTEST = 4;

/** A value the ways a log can show it: whole, line by line, and escaped as in JSON. */
const shapesOf = (value: string): readonly string[] =>
  [value, ...value.split(/\r?\n/), JSON.stringify(value).slice(1, -1)].map(shape => shape.trim()).filter(shape => shape.length >= SHORTEST);

export function hiddenLog(log: string, secrets: readonly string[]): string {
  // The longest first, so a value inside another one can't leave the rest of it behind.
  const shapes = [...new Set(secrets.flatMap(shapesOf))].toSorted((a, b) => b.length - a.length);
  // Colors go first, or one in the middle of a value would keep it from being found.
  const plain = log.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[^\P{C}\n]/gu, '');
  return shapes.reduce((text, shape) => text.replaceAll(shape, '[hidden]'), plain)
    .trimEnd().split('\n').slice(-LINES).map(line => `    ${line.slice(0, LONGEST_LINE)}`).join('\n');
}
