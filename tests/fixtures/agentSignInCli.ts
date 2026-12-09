/**
 * CAP-1039 test stand-in for the CLI: started bare, it refuses for a missing sign-in the way a command does; run again
 * as the sign-in child (`--remote --json`), it answers like the sign-in-only device grant.
 */
import { startAgentSignInInstead } from '../../src/auth/agentSignIn';

if (process.env.CAPY_AGENT_SIGN_IN_CHILD === '1') {
  if (process.env.FAKE_CHILD === 'offline') {
    console.log(JSON.stringify({ ok: false, code: 'SERVICE_ERROR', error: 'Could not reach Capy.' }, null, 2));
    process.exit(1);
  }
  if (process.env.FAKE_CHILD === 'garbage') {
    console.log('not json');
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: false,
    code: 'PAIR_APPROVAL_PENDING',
    error: 'Approve this sign-in.',
    child_args: process.argv.slice(2),
    keys: 'not_sent',
    elicitation: {
      kind: 'link',
      url: 'https://keep.example/pair?c=WXYZ1234',
      code: 'WXYZ-1234',
      fingerprint: 'ab12',
      purpose: 'sign_in',
      expires_at: '2026-12-09T00:05:00.000Z',
      answer: { wait: 'capy --remote --wait --json' },
    },
  }));
  process.exit(3);
}

startAgentSignInInstead(process.argv.includes('--json'), process.env.FAKE_CODE ?? 'AUTH_FAILED', process.env.FAKE_REASON ?? 'no_session');
console.log(JSON.stringify({ refused: true }));
process.exit(1);
