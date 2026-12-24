import { createHash } from 'node:crypto';
import type { Portable } from './exercise';
import type { interactiveFlow } from '../connectors/retrievalEngine';

// Wire schema capysc/capy-connectors 80dafff. Never infer a configured
// source from a project variable, local session or approved template.
type Target = Readonly<{ id: string; organization: string; release: Portable }>;
export type Source = Readonly<{ id: string; label: string; account_id?: string; account_label?: string }>;
export type Selection = Readonly<{ revision: number; configuration: ReturnType<typeof sourceRecord> | null }>;
const invalid = (): never => {
  throw Error('SCOPE_CHANGED');
};
const identifier = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s);
const record = (o: unknown): o is Readonly<Record<string, unknown>> =>
  !!o && typeof o === 'object' && !Array.isArray(o);
export function sourceRecord(target: Target, revision: number, source: Pick<Source, 'id' | 'account_id'>) {
  const { spec, hash } = target.release;
  const resources = [
    ...new Set(spec.operations.filter((op) => op.verb === 'discover').map((op) => op.resource)),
  ];
  if (
    resources.length !== 1 ||
    !identifier(source.id) ||
    !identifier(source.account_id) ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision > 2147483647
  )
    return invalid();
  return {
    configuration: 1,
    connector_id: target.id,
    organization_id: target.organization,
    revision,
    definition: { id: spec.id, version: spec.version, hash },
    account_id: source.account_id,
    resource: resources[0],
    resource_id: source.id,
  } as const;
}
export function selectionOf(target: Target, revision: unknown, data: unknown): Selection {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return invalid();
  if (data === null) return { revision, configuration: null };
  if (
    !record(data) ||
    Object.keys(data).length !== 8 ||
    !identifier(data.resource_id) ||
    !identifier(data.account_id) ||
    !record(data.definition) ||
    Object.keys(data.definition).length !== 3
  )
    return invalid();
  const configuration = sourceRecord(target, revision, { id: data.resource_id, account_id: data.account_id });
  if (
    data.connector_id !== configuration.connector_id ||
    data.organization_id !== target.organization ||
    data.configuration !== 1 ||
    data.revision !== revision ||
    data.resource !== configuration.resource ||
    data.definition.id !== configuration.definition.id ||
    data.definition.version !== configuration.definition.version ||
    data.definition.hash !== configuration.definition.hash
  )
    return invalid();
  return { revision, configuration };
}

export async function requestSourceSave(
  flow: ReturnType<typeof interactiveFlow>,
  deadline: number,
  configuration: ReturnType<typeof sourceRecord>,
  label: string,
  suggested = false,
) {
  const effect = flow.state.writeRequest ? { effect: 'configuration' as const } : {};
  const source = suggested && flow.state.writeRequest
    ? { sourceSuggestion: { id: configuration.resource_id, account: configuration.account_id } } : {};
  const n = flow.nextNumber;
  const id = 'configuration-' + n;
  const turn = { kind: 'connector-configuration', id, configuration, label } as const;
  const fingerprint = createHash('sha256').update(JSON.stringify(turn)).digest('hex');
  const pending = { id, n, ...effect, goal: 'discover', fingerprint, kind: 'confirm', fields: [] } as const;
  await flow.send('turn', { v: 1, ...effect, ...source, turn }, (s) => ({ ...s, pending }));
  const event = await flow.next(deadline);
  if (
    event.kind !== 'answer' ||
    event.secret ||
    event.question.fingerprint !== fingerprint ||
    event.answer.turn !== id ||
    Date.now() >= deadline
  )
    return false;
  flow.update((s) => ({ ...s, pending: null }));
  if ('effect' in effect) return 'effect' in event.answer && event.answer.effect === 'configuration';
  return 'yes' in event.answer && event.answer.yes === true;
}
