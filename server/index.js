// Local API server. On Vercel the files in api/ do the same job.
//  - GET  /api/config         public settings for the web app
//  - POST /api/proof          { id }: a Primus proof of the rain for a cover that is ready to settle
//  - POST /api/dev/mock-proof local chain only: a test proof
//  - POST /api/dev/warp       local chain only: move the clock forward
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { getConfig, rainProof, mockProof, warpLocal, errorResponse } from "./core.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.API_PORT || 8794);
const app = express();
app.use(express.json({ limit: "4kb" }));

const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const { status, body } = errorResponse(err);
    res.status(status).json(body);
  }
};

app.get("/api/config", handle(() => getConfig()));
app.post("/api/proof", handle((req) => rainProof(req.body)));
app.post("/api/dev/mock-proof", handle((req) => mockProof(req.body)));
app.post("/api/dev/warp", handle((req) => warpLocal(req.body)));

if (process.env.NODE_ENV === "production") {
  const dist = path.join(root, "dist");
  app.use(express.static(dist));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
}

app.listen(port, () => console.log(`API on http://localhost:${port} (${getConfig().chain.name})`));
