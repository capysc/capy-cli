/**
 * The onboarding conversation's Set up form and the summary's Files Changed.
 */
import { describe, expect, test } from 'bun:test';
import { filesChanged } from '../../src/commands/setupCommand';
import { setupForm } from '../../src/commands/setupForm';
import { SETUP_COPY } from '../../src/core/setupCopy';

const ORG = { id: 'org-1', name: 'Sample org' };

describe("Set up after Discover's yes", () => {
  const form = (askShare: boolean, scripts: readonly string[]) => setupForm({
    org: ORG,
    setUp: { offered: [], fixed: 'existing', managed: true, newProject: { gaps: { name: true, branch: true, isProtected: false }, suggestedName: 'sample-api' }, ...(scripts.length > 0 ? { scripts } : {}) },
    askShare, answers: {}, variables: 27, envPath: '.env', folder: '/code/sample-api', inGit: askShare,
  });

  test("asks only name, branch, sharing and the local scripts, in that order, with Keep's short questions", () => {
    const fields = form(true, ['dev']).fields;
    expect(fields.map((f) => f.name)).toEqual(['name', 'branch', 'share', 'run_scripts']);
    expect(fields.map((f) => f.question)).toEqual(['Name your project', 'Name your branch', SETUP_COPY.share.question, 'Encrypt your local secrets?']);
    expect(fields[0]).toMatchObject({ default: 'sample-api' });
    expect(fields[1]).toMatchObject({ default: 'development' });
    // Nothing under the name and branch, and none under the sharing question either.
    expect(fields.slice(0, 3).every((f) => f.description === undefined)).toBe(true);
    expect(fields.map((f) => f.name)).not.toContain('choice');
    expect(fields.map((f) => f.name)).not.toContain('discover');
    expect(fields.map((f) => f.name)).not.toContain('protected');
  });

  test('outside Git there is no sharing question, and without local scripts no scripts question', () => {
    expect(form(false, []).fields.map((f) => f.name)).toEqual(['name', 'branch']);
  });
});

describe('Files Changed', () => {
  test('lists each file the run changed, by what the run did, never by its name', () => {
    expect(filesChanged({ env_encrypted: true, keep_lock_written: true, scripts: { file: 'package.json', wrapped: ['dev'], skipped: [] } }, true)).toEqual([
      { path: '.env', change: 'encrypted' },
      { path: '.gitignore', change: 'ignore_rules_added' },
      { path: 'package.json', change: 'scripts_wrapped', scripts: ['dev'] },
      { path: 'keep.lock', change: 'written' },
    ]);
  });

  test('an .env left as it was, untouched scripts and an unchanged .gitignore are not listed', () => {
    expect(filesChanged({ env_encrypted: false, keep_lock_written: true, scripts: { file: 'package.json', wrapped: [], skipped: [] } }, false)).toEqual([
      { path: 'keep.lock', change: 'written' },
    ]);
  });
});

describe('Files Changed lists the agent instructions files this run wrote', () => {
  test('AGENTS.md and CLAUDE.md appear only when created or updated, by the action their writer reported', () => {
    const agentsFiles = [{ path: 'AGENTS.md', action: 'created' }, { path: 'CLAUDE.md', action: 'updated' }, { path: 'GEMINI.md', action: 'unchanged' }, { path: 'X.md', action: 'absent' }];
    expect(filesChanged({ env_encrypted: false, agents_files: agentsFiles }, false)).toEqual([
      { path: 'AGENTS.md', change: 'written' },
      { path: 'CLAUDE.md', change: 'written' },
    ]);
    expect(filesChanged({ agents_files: [{ path: 'AGENTS.md', action: 'unchanged' }] }, false)).toEqual([]);
  });
});
