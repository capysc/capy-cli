import { App } from "@modelcontextprotocol/ext-apps";

type Opt = { value: string; label: string; description?: string };
type Field = { name: string; type: "string"; pattern: string; default?: string; question?: string; description?: string; options?: Opt[]; other?: boolean };
type Form = { kind: "form"; question: string; display?: string; fields: Field[]; answer: { rerun: string } };

const root = document.getElementById("root")!;
const app = new App({ name: "capy-form-test", version: "0.0.1" });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, any> = {}, ...kids: (Node | string)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) (k === "class" ? (e.className = v) : (e as any)[k] = v);
  for (const c of kids) e.append(c);
  return e;
}

// Generative: one component per field kind, picked from the CLI's schema. No per-question layout.
function fieldView(f: Field, values: Record<string, string>) {
  const box = el("fieldset", { class: "field" }, el("legend", {}, f.question ?? f.name));
  if (f.description) box.append(el("p", { class: "desc" }, f.description));
  if (f.options) {
    const choices = [...f.options];
    if (f.other) choices.push({ value: "__other__", label: "Other" });
    for (const o of choices) {
      const id = `${f.name}-${o.value}`;
      const input = el("input", { type: "radio", name: f.name, id, value: o.value, checked: f.default === o.value });
      const other = o.value === "__other__" ? el("input", { type: "text", class: "other", placeholder: f.question ?? "" }) : null;
      input.addEventListener("change", () => { values[f.name] = o.value === "__other__" ? (other as HTMLInputElement).value : o.value; });
      other?.addEventListener("input", () => { if ((input as HTMLInputElement).checked) values[f.name] = (other as HTMLInputElement).value; });
      box.append(el("label", { class: "opt", htmlFor: id }, input, el("span", {}, el("b", {}, o.label), o.description ? el("small", {}, o.description) : ""), ...(other ? [other] : [])));
    }
    if (f.default !== undefined) values[f.name] = f.default;
  } else {
    const input = el("input", { type: "text", value: f.default ?? "", placeholder: f.default ?? "" }) as HTMLInputElement;
    if (f.default !== undefined) values[f.name] = f.default;
    input.addEventListener("input", () => (values[f.name] = input.value));
    box.append(input);
  }
  return box;
}

function render(form: Form) {
  const values: Record<string, string> = {};
  root.replaceChildren();
  root.append(el("h2", {}, form.question));
  const status = el("p", { class: "status" });
  const fields = form.fields.map((f) => fieldView(f, values));
  const submit = el("button", { type: "submit" }, "Continue");
  const formEl = el("form", {}, ...fields, submit, status);
  formEl.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    for (const f of form.fields) {
      const v = values[f.name];
      if (v === undefined || !new RegExp(f.pattern).test(v)) { status.textContent = `Answer “${f.question ?? f.name}”.`; return; }
    }
    submit.disabled = true; status.textContent = "Sending…";
    const r = await app.callServerTool({ name: "capy_form_test_submit", arguments: { values } });
    const text = (r.content?.[0] as any)?.text ?? "";
    status.textContent = r.isError ? text : "Sent. Claude is continuing.";
    if (!r.isError) await app.sendMessage({ role: "user", content: [{ type: "text", text: `Form answered: ${text}` }] });
  });
  root.append(formEl);
}

app.ontoolresult = (p) => {
  const form = (p.structuredContent as any)?.elicitation as Form | undefined;
  if (form) render(form); else root.textContent = "No form in the tool result.";
};
app.connect().then(() => { if (!root.childElementCount) root.textContent = "Waiting for the form…"; });
