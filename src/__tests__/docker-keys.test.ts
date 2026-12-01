import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { dockerKeysArgs } from "../cli/cmd-docker.js";

// Windows checkouts may use CRLF line endings.
const compose = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8").replace(/\r\n/g, "\n");

describe("Docker keeps the API key database", () => {
  it("stores the database on a named volume in compose", () => {
    expect(compose).toMatch(/- cc-router-data:\/data\b/);
    expect(compose).toMatch(/^volumes:\n\s+cc-router-data:/m);
    expect(compose).toContain("DB_PATH=/data/router.db");
  });

  it("defaults DB_PATH to the data volume in the image", () => {
    expect(dockerfile).toContain("ENV DB_PATH=/data/router.db");
  });
});

describe("dockerKeysArgs", () => {
  it("runs the keys command inside the cc-router container", () => {
    expect(dockerKeysArgs("/x/docker-compose.yml", ["revoke", "svc"])).toEqual([
      "compose", "-f", "/x/docker-compose.yml", "exec", "cc-router", "node", "dist/cli/index.js", "keys", "revoke", "svc",
    ]);
  });
});
