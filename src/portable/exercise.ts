import { scriptFields } from './savedFields';
import { isDeepStrictEqual } from 'node:util';
import { newQuickJSWASMModuleFromVariant, Scope, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { type parsePinnedRelease } from './definition';

export type Portable = ReturnType<typeof parsePinnedRelease>;
type Row = Readonly<Record<string, unknown>>;
const record = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const reject = (): never => {
  throw new Error('EXERCISE_FAILED');
};

// A new VM for each call. No host imports, filesystem, network, process, tool execution or console.
// Only the result string crosses back. Guest exceptions and return data are never logged.
function evaluate(wasm: QuickJSWASMModule, source: string, input: Row) {
  const until = performance.now() + 150;
  return Scope.withScope((scope) => {
    const runtime = scope.manage(
      wasm.newRuntime({
        memoryLimitBytes: 4 * 1024 * 1024,
        maxStackSizeBytes: 128 * 1024,
        interruptHandler: () => performance.now() >= until,
        moduleLoader: (name) => (name === 'operation.mjs' ? source : { error: new Error('IMPORT_DENIED') }),
      }),
    );
    const vm = scope.manage(runtime.newContext());
    const program = [
      "import operation from 'operation.mjs'",
      'const input = JSON.parse(' + JSON.stringify(JSON.stringify(input)) + ')',
      'const call = () => { try { return { output: operation(input) } } catch { return { rejected: true } } }',
      'export default JSON.stringify(call())',
    ].join('\n');
    const result = scope.manage(vm.evalCode(program, 'fixture.mjs', { type: 'module' }));
    if (result.error || performance.now() >= until) return reject();
    const value = scope.manage(vm.getProp(result.value, 'default'));
    if (vm.typeof(value) !== 'string') return reject();
    const text = vm.getString(value);
    if (Buffer.byteLength(text) > 65536) return reject();
    const data: unknown = JSON.parse(text);
    if (!record(data)) return reject();
    return data;
  });
}

// Only data crosses the sandbox. Each evaluation starts with a fresh runtime.
export async function isolatedEvaluator(source: string) {
  const wasm = await newQuickJSWASMModuleFromVariant(variant);
  return (input: Row): Row => {
    const { output } = evaluate(wasm, source, input);
    return record(output) ? output : reject();
  };
}

const validText = (s: unknown) => typeof s === 'string' && s.length > 0 && !/[\p{C}]/u.test(s);
function validResponse(verb: string, fields: readonly string[], output: unknown) {
  if (verb === 'inspect') {
    if (!record(output) || Object.keys(output).length !== 2 || typeof output.ready !== 'boolean' ||
        !Array.isArray(output.records) || output.records.length > 64 ||
        (output.ready && output.records.length > 0)) return false;
    return output.records.every((entry: unknown) =>
      record(entry) && Object.keys(entry).length > 0 && Object.keys(entry).length <= 12 &&
      Object.entries(entry).every(([key, value]) =>
        /^[a-z][a-z0-9_]{0,39}$/.test(key) &&
        (Number.isSafeInteger(value) || (typeof value === 'string' && value.length <= 2048 && validText(value))),
      ),
    );
  }
  if (verb === 'discover')
    return (
      Array.isArray(output) &&
      output.every(
        (r: unknown) =>
          record(r) &&
          validText(r.id) &&
          validText(r.label) &&
          (Object.keys(r).length === 2 ||
            ((Object.keys(r).length === 3 ||
                (Object.keys(r).length === 4 && validText(r.account_label))) &&
              typeof r.account_id === 'string' &&
              /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(r.account_id))),
      ) &&
      new Set(output.map((r: Row) => r.id)).size === output.length
    );
  return (
    record(output) &&
    Object.keys(output).length === fields.length &&
    fields.every((field) => Object.hasOwn(output, field) && validText(output[field]))
  );
}

// Live and offline calls share the same isolated evaluator and output checks.
// This boundary only describes I/O. The runner must authorize each request separately.
export async function operationRunner(portable: Portable) {
  const wasm = await newQuickJSWASMModuleFromVariant(variant);
  return (verb: 'discover' | 'read' | 'inspect' | 'mint', access: string, input: Row) => {
    const route = portable.spec.access.find((a) => a.id === access);
    const ops = portable.spec.operations.filter((o) => o.verb === verb && o.access.includes(access));
    if (!route || ops.length !== 1) return reject();
    const [op] = ops;
    const handler = portable.implementations.find(
      (i) => i.operation === op.id && i.access === access,
    )?.handler;
    const phase = input.phase;
    if (handler?.kind !== 'script' || !['response', 'request', 'login'].includes(String(phase)))
      return reject();
    const result = evaluate(wasm, portable.scripts[handler.path], { ...input, access });
    if (phase === 'response') {
      const fields = scriptFields(portable.spec, op);
      const required = verb === 'read' && route.method === 'api' && route.auth === 'tool_login'
        ? fields.filter(name => Object.hasOwn(input, name) ||
          !portable.spec.fields.some(f => f.field === name && f.type === 'email'))
        : fields;
      if (!validResponse(verb, required, result.output)) return reject();
      return result.output;
    }
    return request(portable.spec, route, String(phase), result.output, verb, true);
  };
}

export async function exercise(portable: Portable, hash: string, fixtures: unknown) {
  if (portable.hash !== hash || !Array.isArray(fixtures) || !fixtures.length || fixtures.length > 128)
    return reject();
  const { spec, implementations, scripts } = portable;
  const wasm = await newQuickJSWASMModuleFromVariant(variant);
  const deadline = performance.now() + 5000;
  const passed = fixtures.map((example: unknown) => {
    if (performance.now() >= deadline || !record(example) || !record(example.input)) return reject();
    const { operation, access, input } = example;
    const op = spec.operations.find((o) => o.id === operation);
    const handler = implementations.find((i) => i.operation === operation && i.access === access)?.handler;
    if (!op || !handler || !['discover', 'read', 'inspect', 'mint'].includes(op.verb) || !op.access.includes(String(access)))
      return reject();
    const { phase } = input;
    if (phase !== 'request' && phase !== 'response' && phase !== 'login') return reject();
    const negative = example.reject === true;
    if (negative === Object.hasOwn(example, 'expected') || (negative && phase !== 'response'))
      return reject();
    const args = { ...input, access };
    const result =
      handler.kind === 'script'
        ? evaluate(wasm, scripts[handler.path], args)
        : project(handler.columns, input);
    if (negative) {
      if (result.rejected !== true) return reject();
    } else {
      const route = spec.access.find((a) => a.id === access);
      if (!route) return reject();
      const checked = phase === 'response' ? result.output : request(spec, route, phase, result.output, op.verb);
      if (!Object.hasOwn(result, 'output') || !isDeepStrictEqual(checked, example.expected)) return reject();
      if (phase === 'response' && !validResponse(op.verb, scriptFields(spec, op), result.output)) return reject();
      if (phase !== 'response' && !record(result.output)) return reject();
    }
    return { operation, access, phase, negative };
  });
  for (const { operation, access, handler } of implementations) {
    const cases = passed.filter((c) => c.operation === operation && c.access === access);
    const login = spec.access.some(a => a.id === access && a.auth === 'tool_login') &&
      spec.operations.some(o => o.id === operation && o.verb === 'discover');
    if (login && !cases.some(c => c.phase === 'login')) throw Error('LOGIN_CASE_REQUIRED');
    if (
      !cases.some((c) => c.phase === 'response' && !c.negative) ||
      !cases.some((c) => c.negative) ||
      (handler.kind === 'script' && !cases.some((c) => c.phase === 'request'))
    )
      return reject();
  }
  return {
    hash,
    implementations: implementations.length,
    cases: passed.length,
    offline: true,
    executionAuthorized: false,
  };
}

function project(
  columns: readonly Readonly<{ field: string; from: string; key: string }>[],
  input: Row,
): Row {
  if (input.phase !== 'response') return reject();
  const entries = columns.map(({ field, from, key }) => {
    const row = input[from];
    return [field, record(row) && Object.hasOwn(row, key) ? row[key] : undefined] as const;
  });
  return entries.every(([, v]) => validText(v))
    ? { output: Object.fromEntries(entries) }
    : { rejected: true };
}

// Check inert descriptions only. No tool is invoked and no request is sent.
function request(
  spec: Portable['spec'],
  route: Portable['spec']['access'][number],
  phase: string,
  value: unknown,
  verb: string,
  executing = false,
) {
  if (!record(value)) return reject();
  const allowed = (text: unknown) => {
    if (typeof text !== 'string' || !validText(text)) return false;
    const url = new URL(text);
    return (
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      spec.hosts.includes(url.hostname)
    );
  };
  // A mint handler can describe a request, never send it. Authentication,
  // policy matching and separate approval remain the runner's responsibility.
  if (verb === 'mint') {
    if (phase !== 'request' || route.method !== 'api' || !allowed(value.url) ||
        value.method !== 'POST' || Object.keys(value).length !== 3 || !record(value.body) ||
        !Object.keys(value.body).length || Object.keys(value.body).length > 32 ||
        !Object.entries(value.body).every(([k,v]) =>
          /^[a-z][a-z0-9_]{0,62}$/.test(k) && typeof v === 'string' && v.length <= 256 && validText(v)))
      return reject();
    return value;
  }
  if (phase === 'login' || route.method === 'cli') {
    if (phase === 'login' && (verb !== 'discover' || route.auth !== 'tool_login' ||
        typeof value.challenge !== 'string' || !allowed(value.challenge) || /[?#]/.test(value.challenge) ||
        value.reply !== 'sealed_verification_code')) return reject();
    if (
      !route.tool ||
      value.tool !== route.tool ||
      !Array.isArray(value.args) ||
      !value.args.every(validText)
    )
      return reject();
    return value;
  }
  if (!allowed(value.url)) return reject();
  if (route.method === 'browser') {
    const fields = guidance(value);
    return executing && route.auth === 'client_sealed' ? value : fields;
  }
  if (value.method !== 'GET' || Object.keys(value).length !== 2) return reject();
  return value;
}

// Keep owns wording. Compare the destination and guided fields only.
function guidance(value: unknown) {
  if (
    !record(value) ||
    !record(value.line) ||
    !Object.keys(value.line).length ||
    !Object.values(value.line).every(validText)
  )
    return reject();
  return { ...value, line: Object.keys(value.line).toSorted() };
}
