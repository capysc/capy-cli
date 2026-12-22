import { confirm, type interactiveFlow } from '../connectors/retrievalEngine';
import { FlowDeclined } from '../connectors/resolveFlowConflicts';
import type { Selection } from './configuration';
import { ProviderFailure, UnconfirmedIssue } from './providerFailure';
import { ambiguousIssueCopy, recoveryCopy } from './recoveryCopy';

export type Checkpoint = Readonly<{
  selection: Selection;
  sourceLabel?: string;
  inputs?: Readonly<Record<string, string>>;
}>;

// The source may have been saved during this attempt. Carry it forward, never
// revert to an unconfigured connector or persist user input to recovery storage.
export class AfterSelection extends Error {
  constructor(readonly point: Checkpoint, readonly failure: ProviderFailure | UnconfirmedIssue) {
    super(failure.message);
  }
}

type Recovery = Readonly<{
  flow: ReturnType<typeof interactiveFlow>;
  deadline: number;
  label: string;
  check: (selection: Selection) => Promise<void>;
  accessStep: () => Promise<void>;
  resource?: string;
  resetSession?: () => void;
}>;

export async function withAccessRecovery<T>(ctx: Recovery, point: Checkpoint,
  attempt: (point: Checkpoint) => Promise<T>): Promise<T> {
  try {
    return await attempt(point);
  } catch (caught) {
    const next = caught instanceof AfterSelection ? caught.point : point;
    const error = caught instanceof AfterSelection ? caught.failure : caught;
    if (!(error instanceof ProviderFailure || error instanceof UnconfirmedIssue)) throw caught;
    const validate = async () => {
      if (ctx.flow.state.pending || Date.now() >= ctx.deadline) throw error;
      await ctx.check(next.selection);
    };
    await validate();
    await ctx.accessStep();
    const retryKey = ctx.resetSession && error instanceof ProviderFailure && error.stage === 'inspect';
    const message = error instanceof UnconfirmedIssue ? ambiguousIssueCopy(ctx.label)
      : retryKey ? { question: 'Check the key again?', detail: 'Capy could not verify this key for the selected source. Check the account and key permissions.', action: 'Enter key again' }
      : recoveryCopy(ctx.label, error.reason, error.stage, error.status, ctx.resource);
    const ask = async (): Promise<void> => {
      await validate();
      if (!await confirm(ctx.flow, ctx.deadline, 'connector', message.question, message.detail, message.action,
        [next.selection, error.message], undefined, 'access-retry')) throw new FlowDeclined();
      await validate();
      if (error instanceof UnconfirmedIssue && !error.saved()) return ask();
    };
    await ask();
    if (!retryKey) ctx.resetSession?.();
    return withAccessRecovery(ctx, next, attempt);
  }
}
