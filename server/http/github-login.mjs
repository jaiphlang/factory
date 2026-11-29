// GitHub as the identity provider: the one implementation of the small
// interface accounts.mjs uses, so OIDC can be added beside it.
//
//   id                                        "github"
//   authorizeUrl({ state, redirectUri, scope })  where to send the browser
//   exchange({ code, redirectUri })           -> { login, credential }
//   teams(credential)                         -> ["org/team-slug", ...] (lowercase)
//
// A failure throws a ProviderError. Its message never holds a response body,
// the client secret or a token. `denied` marks GitHub refusing the
// credential, as against not answering.

const TIMEOUT_MS = 10_000;

export class ProviderError extends Error {
  constructor(message, { denied = false } = {}) {
    super(message);
    this.denied = denied;
  }
}

export function githubProvider({ clientId, clientSecret, fetchImpl = fetch, webBase = "https://github.com", apiBase = "https://api.github.com" }) {
  const web = webBase.replace(/\/+$/, "");
  const api = apiBase.replace(/\/+$/, "");

  async function call(url, options) {
    let response;
    try {
      response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new ProviderError("GitHub did not answer");
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) throw new ProviderError("GitHub refused the request", { denied: true });
    if (!response.ok) throw new ProviderError(`GitHub answered ${response.status}`);
    try {
      return await response.json();
    } catch {
      throw new ProviderError("GitHub sent an answer that is not JSON");
    }
  }

  const bearer = (credential) => ({ authorization: `Bearer ${credential}`, accept: "application/vnd.github+json", "user-agent": "jaiph-factory" });

  return {
    id: "github",

    authorizeUrl({ state, redirectUri, scope }) {
      const url = new URL(`${web}/login/oauth/authorize`);
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, scope, state, allow_signup: "false" }).toString();
      return url.href;
    },

    async exchange({ code, redirectUri }) {
      const token = await call(`${web}/login/oauth/access_token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": "jaiph-factory" },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
      });
      if (typeof token.access_token !== "string" || !token.access_token) throw new ProviderError("GitHub did not accept the sign-in", { denied: true });
      const user = await call(`${api}/user`, { headers: bearer(token.access_token) });
      if (typeof user.login !== "string" || !user.login) throw new ProviderError("GitHub did not name the user");
      return { login: user.login, credential: token.access_token };
    },

    async teams(credential) {
      const found = [];
      for (let page = 1; page <= 5; page += 1) {
        const list = await call(`${api}/user/teams?per_page=100&page=${page}`, { headers: bearer(credential) });
        if (!Array.isArray(list)) throw new ProviderError("GitHub sent an unexpected team list");
        for (const team of list) if (team?.organization?.login && team.slug) found.push(`${team.organization.login}/${team.slug}`.toLowerCase());
        if (list.length < 100) break;
      }
      return found;
    },
  };
}
