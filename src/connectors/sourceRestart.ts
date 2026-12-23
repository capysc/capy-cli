import type { Event } from '../conversation/engine';

// This is a control answer, never a field value, cancellation or approval.
// Only the two pre-effect questions call this, after the engine checks the ack.
export class SourceRestart extends Error {}

export function checkSourceRestart(event: Event, id: string) {
  if (event.kind === 'answer' && !event.secret && event.answer.turn === id &&
      event.question.id === id && event.question.fingerprint === id && 'values' in event.answer &&
      Object.keys(event.answer.values).length === 1 && event.answer.values.action === 'restart')
    throw new SourceRestart();
}
