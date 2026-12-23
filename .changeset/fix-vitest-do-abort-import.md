---
"@cloudflare/vitest-plugin": patch
---

Run Vite `ModuleRunner`'s shared `cachedModule` lookup and unevaluated `cachedRequest` evaluation inside the Runner Durable Object's I/O context so aborting a user Durable Object mid-import cannot strand a shared promise and hang later imports of that module (#16785).
