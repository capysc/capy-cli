/** `capy info --json` says when a repo's Capy section is from another version; this is what it asks. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentsBlockOutdated, writeAgentsBlock } from '../../src/commands/agentsCommand';
import { AGENTS_BLOCK_BEGIN, AGENTS_BLOCK_END } from '../../src/core/agentsBlockPlan';

const dir = { path: '' };
beforeEach(() => { dir.path = mkdtempSync(join(tmpdir(), 'capy-outdated-')); });
afterEach(() => rmSync(dir.path, { recursive: true, force: true }));

test('no section, or the current one: not outdated', () => {
  expect(agentsBlockOutdated(dir.path)).toBe(false);
  writeFileSync(join(dir.path, 'AGENTS.md'), '# Mine\n');
  expect(agentsBlockOutdated(dir.path)).toBe(false);
  writeAgentsBlock(dir.path);
  expect(agentsBlockOutdated(dir.path)).toBe(false);
});

test('another version in either file is outdated, and a write brings it up to date', () => {
  writeAgentsBlock(dir.path);
  writeFileSync(join(dir.path, 'CLAUDE.md'), `# Mine\n\n${AGENTS_BLOCK_BEGIN}\nold rules\n${AGENTS_BLOCK_END}\n`);
  expect(agentsBlockOutdated(dir.path)).toBe(true);
  writeAgentsBlock(dir.path);
  expect(agentsBlockOutdated(dir.path)).toBe(false);
});

test('broken markers are not judged', () => {
  writeFileSync(join(dir.path, 'AGENTS.md'), `${AGENTS_BLOCK_BEGIN}\nold rules\n`);
  expect(agentsBlockOutdated(dir.path)).toBe(false);
});
