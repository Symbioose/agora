import type { FastifyInstance } from "fastify";
import { isHost } from "../host.js";
import * as system from "../system.js";
import * as usage from "../usage.js";

/** The machine's vitals and the accounts' plan limits (ported from argos). */
export async function supervisionRoutes(app: FastifyInstance) {
  app.get("/api/system", async (req, reply) => {
    if (!isHost(req.authUser)) return reply.code(403).send({ error: "host only" });
    return system.latest();
  });
  app.get("/api/usage", async (req, reply) => {
    if (!isHost(req.authUser)) return reply.code(403).send({ error: "host only" });
    return usage.snapshot();
  });
  app.post("/api/usage/refresh", async (req, reply) => {
    if (!isHost(req.authUser)) return reply.code(403).send({ error: "host only" });
    return usage.refresh();
  });
}
