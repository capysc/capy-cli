/**
 * CAP-981, cardinal rule (Vincent, 2026-12-01: "ENSURE NOTHING EVEN CLOSE TO SUMMARY.MD HAPPENS EVER AGAIN").
 *
 * Every fact has one structured, validated source with one writer. Display output (markdown, the setup summary,
 * labels, messages) is generated from state and never written to a file to be read back, never parsed, and never
 * the source of keep.lock or deploy.json. These checks fail the build when code starts to do that.
 */
import { describe, test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(import.meta.dir, '..', '..', 'src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const FILES = sources(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf-8') }));

/** Code without comments, so a doc pointer such as `docs/x.md` in a comment is not a file the code touches. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/.*$/gm, '$1');

/** Markdown files the CLI may touch: the repo's agent instructions, where Capy manages only its own block. */
const MARKDOWN_ALLOWED = new Set(['AGENTS.md', 'CLAUDE.md']);

describe('authoritative state only (CAP-981)', () => {
  test('no code names a markdown file other than the agent instruction files Capy keeps its block in', () => {
    const found = FILES.flatMap(({ path, text }) =>
      [...code(text).matchAll(/['"`]([^'"`\s]*\.md)['"`]/g)].map((m) => m[1]!).filter((name) => !MARKDOWN_ALLOWED.has(name)).map((name) => `${path}: ${name}`),
    );
    expect(found).toEqual([]);
  });

  test('no summary file is written or read', () => {
    const found = FILES.filter(({ text }) => /summary\.md|summary_path|writeSummaryFile|\.capy\/icons/.test(code(text))).map(({ path }) => path);
    expect(found).toEqual([]);
  });

  test('the setup summary is pure presentation: it does no I/O', () => {
    const summary = FILES.find(({ path }) => path === join('core', 'summary.ts'))!;
    expect(summary).toBeDefined();
    expect(/from ['"](node:)?fs['"]|from ['"](node:)?child_process['"]/.test(summary.text)).toBe(false);
  });

  test('code that writes keep.lock or deploy.json never imports the setup summary', () => {
    const writers = /\b(writeKeepFile|uploadKeepOnly|writeDeployConfig|upsertTarget|attachConnector|addMinimalTargets)\(/;
    const importsSummary = /from ['"](\.\.?\/)+(core\/)?summary['"]/;
    const found = FILES.filter(({ path, text }) => path !== join('core', 'summary.ts') && writers.test(code(text)) && importsSummary.test(text)).map(({ path }) => path);
    expect(found).toEqual([]);
  });
});
