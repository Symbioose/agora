import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * GitHub via the `gh` CLI: the owner authenticates once with `gh auth login`
 * inside an agora terminal session, then agora can list and clone his repos.
 */
export async function githubRoutes(app: FastifyInstance) {
  app.get("/api/github/repos", async (_req, reply) => {
    try {
      // Owned repos + repos where the user is a collaborator or an org member.
      const { stdout } = await exec(
        "gh",
        [
          "api",
          "--paginate",
          "-X",
          "GET",
          "user/repos",
          "-f",
          "affiliation=owner,collaborator,organization_member",
          "-f",
          "sort=updated",
          "-f",
          "per_page=100",
          "--jq",
          ".[] | {nameWithOwner: .full_name, description: (.description // \"\"), updatedAt: .updated_at, isPrivate: .private, url: .html_url}",
        ],
        { timeout: 30_000, maxBuffer: 20 * 1024 * 1024 }
      );
      const repos = stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .slice(0, 300);
      return { repos };
    } catch (err) {
      const msg = String(err);
      if (/not logged|auth|ENOENT/i.test(msg)) {
        return reply.code(409).send({
          error: "gh not authenticated — run `gh auth login` in a terminal session",
        });
      }
      return reply.code(502).send({ error: msg.slice(0, 300) });
    }
  });
}
