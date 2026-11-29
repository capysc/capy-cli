import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
// @ts-ignore
import HTML from "../dist/index.html";

const URI = "ui://capy/form-test-v1.html";
// A copy of the CLI's setup form shape (capy-cli setupForm.ts wording), only for the render test.
const SAMPLE = {
  kind: "form",
  question: "How should Capy set up this folder?",
  fields: [
    { name: "choice", type: "string", pattern: "^(create|link|skip)$", question: "How do you want to set up this folder?", options: [
      { value: "create", label: "Create a new Capy project from the existing .env file", description: "Encrypts the .env into a new project" },
      { value: "link", label: "Start from another project", description: "Use secrets from a project you already have" },
      { value: "skip", label: "Skip project setup for now", description: "Nothing is created" } ] },
    { name: "discover", type: "string", pattern: "^(yes|no)$", question: "Discover services?", default: "yes", options: [
      { value: "yes", label: "Yes", description: "Discover services" }, { value: "no", label: "No", description: "Set up without discovering services" } ] },
    { name: "name", type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$", question: "What should the project be called?", default: "my-app" },
    { name: "branch", type: "string", pattern: "^[a-z0-9][a-z0-9/_-]{0,62}$", question: "What should the first branch be called?", default: "development" },
  ],
  answer: { rerun: "capy setup --choice <choice> --discover <discover> --name <name> --branch <branch>" },
};

const server = new McpServer({ name: "capy-form-test", version: "0.0.1" });
registerAppResource(server, "Capy form", URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
  contents: [{ uri: URI, mimeType: RESOURCE_MIME_TYPE, text: HTML }],
}));
registerAppTool(server, "capy_form_test", {
  title: "Show the Capy setup form (test)",
  description: "Render test: shows a sample Capy setup form. Call it when asked to test the Capy form.",
  _meta: { ui: { resourceUri: URI } },
}, async () => ({
  content: [{ type: "text", text: `${SAMPLE.question}\n(Text fallback: the form shows here when the app supports MCP Apps.)` }],
  structuredContent: { elicitation: SAMPLE },
}));
registerAppTool(server, "capy_form_test_submit", {
  title: "Submit the Capy form (test)",
  description: "Called by the form itself.",
  inputSchema: { values: z.record(z.string(), z.string()) },
  _meta: { ui: { resourceUri: URI, visibility: ["app"] } },
}, async ({ values }) => {
  const cmd = SAMPLE.answer.rerun.replace(/<(\w+)>/g, (_, k) => JSON.stringify(values[k] ?? ""));
  return { content: [{ type: "text", text: `would run: ${cmd}` }] };
});
await server.connect(new StdioServerTransport());
