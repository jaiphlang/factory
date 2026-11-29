import assert from "node:assert/strict";
import { test } from "node:test";

import { ProviderError, githubProvider } from "./github-login.mjs";

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("the authorize link names the client, the callback, the scope and the state, and no secret", () => {
  const provider = githubProvider({ clientId: "cid", clientSecret: "topsecret" });
  const url = provider.authorizeUrl({ state: "s1", redirectUri: "http://127.0.0.1:7433/api/auth/github/callback", scope: "read:user" });
  assert.ok(url.startsWith("https://github.com/login/oauth/authorize?"));
  const query = new URL(url).searchParams;
  assert.deepEqual([query.get("client_id"), query.get("state"), query.get("scope"), query.get("redirect_uri")], ["cid", "s1", "read:user", "http://127.0.0.1:7433/api/auth/github/callback"]);
  assert.ok(!url.includes("topsecret"));
});

test("a code becomes a login and a credential; teams are org/slug in lowercase", async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(String(url));
    if (String(url).endsWith("/login/oauth/access_token")) return reply({ access_token: "gho_x" });
    if (String(url).endsWith("/user")) return options.headers.authorization === "Bearer gho_x" ? reply({ login: "Octocat" }) : reply({}, 401);
    return reply([{ slug: "Reviewers", organization: { login: "Acme" } }]);
  };
  const provider = githubProvider({ clientId: "cid", clientSecret: "s", fetchImpl });
  assert.deepEqual(await provider.exchange({ code: "c", redirectUri: "r" }), { login: "Octocat", credential: "gho_x" });
  assert.deepEqual(await provider.teams("gho_x"), ["acme/reviewers"]);
  assert.ok(seen.some((url) => url.startsWith("https://api.github.com/user/teams")));
});

test("a failure carries a plain message, never the secret or a response body", async () => {
  const bad = githubProvider({ clientId: "cid", clientSecret: "topsecret", fetchImpl: async () => reply({ error: "bad_verification_code", detail: "topsecret" }) });
  await assert.rejects(() => bad.exchange({ code: "c", redirectUri: "r" }), (error) => error instanceof ProviderError && error.denied && !error.message.includes("topsecret"));
  const down = githubProvider({ clientId: "cid", clientSecret: "topsecret", fetchImpl: async () => { throw new Error("connect ECONNREFUSED topsecret"); } });
  await assert.rejects(() => down.teams("t"), (error) => error instanceof ProviderError && !error.denied && !error.message.includes("topsecret"));
});
