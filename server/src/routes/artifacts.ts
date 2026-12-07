import type { FastifyInstance } from "fastify";
import { artifactToken, scopeAllows, type AuthUser } from "../auth.js";
import { listArtifacts, type ArtifactEntry } from "../artifactIndex.js";
import { isHost } from "../host.js";

/** A page with no known project is the host's alone. */
const visible = (user: AuthUser | undefined, a: ArtifactEntry) =>
  isHost(user) || (!!a.project && scopeAllows(user, a.project));

export async function artifactRoutes(app: FastifyInstance) {
  app.get("/api/artifacts", async (req) => ({
    artifacts: listArtifacts().filter((a) => visible(req.authUser, a)),
  }));

  // the same signed, expiring link `agora artifact` prints
  app.post<{ Params: { name: string } }>("/api/artifacts/:name/share", async (req, reply) => {
    const entry = listArtifacts().find((a) => a.name === req.params.name);
    if (!entry || !visible(req.authUser, entry)) return reply.code(404).send({ error: "not found" });
    return { path: `/artifacts/${entry.name}?t=${artifactToken(entry.name)}` };
  });
}
