// A sibling child's landed snapshot. The mount is declared in this factory's
// context; nothing here infers one. This factory asks its parent, and the
// parent reads the path from the sibling's own /api/status. A sibling on
// another host is a note, and the build still runs.

import { hostname } from "node:os";

import { mountable } from "../workspace/index.mjs";
import { request } from "./remote.mjs";

export async function siblingLanded(factory, id) {
  const parent = factory.config.parent;
  if (!parent?.url) return { error: `no sibling child "${id}"` };
  const ask = () => request(factory, { ...parent, id: "parent", label: "the parent factory" }, "GET", `/children/${encodeURIComponent(id)}/landed`);
  try {
    let data;
    try {
      data = await ask();
    } catch (error) {
      if (error.status === 404) throw error;
      await new Promise((done) => setTimeout(done, 200));
      data = await ask();
    }
    return mountable({ ...data, id }, { ownClone: factory.config.cloneDir, host: hostname() });
  } catch (error) {
    return { error: error.status === 404 ? `no sibling child "${id}"` : `sibling "${id}" is unreachable` };
  }
}
