const { chromium } = require("playwright"); const fs = require("fs"); const { spawn } = require("child_process"); (async () => {
const html = fs.readFileSync("dist/index.html", "utf8");
const srv = spawn("node", ["dist/capy-form-test.mjs"]); let sbuf = ""; const pend = {};
srv.stdout.on("data", d => { sbuf += d; let i; while ((i = sbuf.indexOf("\n")) >= 0) { const m = JSON.parse(sbuf.slice(0, i)); sbuf = sbuf.slice(i + 1); pend[m.id]?.(m); } });
let nid = 100; const rpc = (method, params) => new Promise(r => { const id = nid++; pend[id] = r; srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "h", version: "1" } });
const tool = await rpc("tools/call", { name: "capy_form_test", arguments: {} });
const b = await chromium.launch(); const page = await b.newPage({ viewport: { width: 560, height: 900 } });
await page.exposeFunction("callServer", async (method, params) => (await rpc(method, params)));
await page.exposeFunction("log", (s) => console.log("HOST:", s));
await page.setContent(`<iframe id=f style="width:540px;height:880px;border:0"></iframe><script>
const f=document.getElementById('f');
window.addEventListener('message',async e=>{const m=e.data;if(!m||m.jsonrpc!=='2.0')return;log(m.method||('resp '+m.id));
 const reply=r=>f.contentWindow.postMessage({jsonrpc:'2.0',id:m.id,result:r},'*');
 if(m.method==='ui/initialize'){reply({protocolVersion:m.params.protocolVersion,hostInfo:{name:'h',version:'1'},hostCapabilities:{serverTools:{},message:{}},hostContext:{theme:'light'}});}
 else if(m.method==='ui/notifications/initialized'){f.contentWindow.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:window.TOOL},'*');}
 else if(m.method==='tools/call'){const r=await callServer('tools/call',m.params);reply(r.result);}
 else if(m.method==='ui/message'){log('MESSAGE '+JSON.stringify(m.params));reply({});}
 else if(m.id!==undefined&&m.method){reply({});}
});</script>`);
await page.evaluate(([t, h]) => { window.TOOL = t; document.getElementById("f").srcdoc = h; }, [tool.result, html]);
const fr = page.frameLocator("#f");
await fr.locator("text=Start from another project").waitFor();
await page.screenshot({ path: "spike-host-render.png" }).catch(async () => { fs.mkdirSync("/mnt/project-files/desktop-form", { recursive: true }); await page.screenshot({ path: "/mnt/project-files/desktop-form/spike-host-render.png" }); });
await fr.locator("label:has-text('Create a new Capy project')").click();
await fr.locator("button").click(); await page.waitForTimeout(800);
console.log("status:", await fr.locator(".status").textContent());
await b.close(); srv.kill();
})();
