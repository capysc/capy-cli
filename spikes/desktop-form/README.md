# Desktop form render test (CAP-945 spike)

Prototype only, not product code. Spec 3p, ticket CAP-945.

Build (from this folder, needs Node 18+):

    npm init -y >/dev/null
    npm i @modelcontextprotocol/ext-apps@2 @modelcontextprotocol/sdk@1 zod esbuild playwright
    npx esbuild app.ts --bundle --format=esm --minify --outfile=dist/app.js
    node -e 'const fs=require("fs");const js=fs.readFileSync("dist/app.js","utf8").replace(/<\/script/g,"<\\/script");fs.writeFileSync("dist/index.html",fs.readFileSync("index.html","utf8").replace("/*APP*/",()=>js))'
    sed 's#"../dist/index.html"#"./dist/index.html"#' server.ts > server.build.ts
    npx esbuild server.build.ts --bundle --platform=node --format=esm --target=node18 --loader:.html=text --outfile=dist/capy-form-test.mjs --banner:js='import{createRequire}from"module";const require=createRequire(import.meta.url);'

Claude Desktop config (Settings > Developer > Edit Config, under mcpServers), then restart Desktop and say "test the Capy form":

    "capy-form-test": { "command": "/opt/homebrew/bin/node", "args": ["<this folder>/dist/capy-form-test.mjs"] }

Local preview without Desktop: `node fake-host.cjs` (Playwright) answers ui/initialize, posts the tool result, and screenshots the form.
