import { serve } from "@hono/node-server";
import { config } from "./config.js";
import { app } from "./server.js";

serve({ fetch: app.fetch, port: config.port, hostname: "0.0.0.0" }, (info) => {
  console.log(`gateway-patterns service listening on http://0.0.0.0:${info.port}`);
});
