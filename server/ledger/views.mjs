// Read-only views of the issues the store holds (docs/ledger-store.md).
//
// A view reads like the issue, nested objects included, and stays current:
// the store changes the issue under it. Writing to a view is a change that
// bypasses the store. What happens then is the guard's mode, from
// FACTORY_LEDGER_GUARD:
//
//   warn     the default: the write goes through to the issue, as before
//            views existed, and the place it came from is logged once
//            (console.warn), so a missed one shows in the factory's log
//            without stopping work.
//   allow    the write goes through, and nothing is said.
//   record   it goes through, and where it came from is appended as one JSON
//            line to FACTORY_LEDGER_GUARD_LOG: a list of places to convert.
//   throw    the write is refused with an error naming the issue and field.
//            npm test and the chaos run use this.
//
// `plain(value)` returns a copy with every view replaced by a copy of what
// it shows, so a draft that took a value from a view can be written.

import { appendFileSync } from "node:fs";

const MODES = new Set(["warn", "allow", "record", "throw"]);

export function guardMode(env = process.env) {
  const mode = String(env.FACTORY_LEDGER_GUARD ?? "").trim();
  return MODES.has(mode) ? mode : "warn";
}

const warned = new Set();

// The first frame outside the ledger, Node and built-ins (`Proxy.push
// (<anonymous>)`): the code that wrote to the view.
function writer(stack) {
  const lines = String(stack ?? "").split("\n").slice(1);
  const outside = lines.find((line) => !/server\/ledger\/(views|index|file-backend)\.mjs/.test(line) && !/\(node:/.test(line) && !/\(<anonymous>\)\s*$/.test(line));
  return (outside ?? lines[0] ?? "").trim().replace(/^at /, "");
}

export class Views {
  constructor({ mode = guardMode(), log = process.env.FACTORY_LEDGER_GUARD_LOG ?? "" } = {}) {
    this.mode = mode;
    this.log = log;
    this.proxies = new WeakMap(); // object -> its view
    this.targets = new WeakMap(); // view -> the object it shows
  }

  // `id` names the issue in errors and in the record.
  view(target, id) {
    if (target === null || typeof target !== "object") return target;
    if (this.targets.has(target)) return target;
    const known = this.proxies.get(target);
    if (known) return known;
    const views = this;
    const refuse = (key) => views.written(id, key);
    const proxy = new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        return value !== null && typeof value === "object" ? views.view(value, id) : value;
      },
      set(object, key, value) {
        refuse(key);
        // As before views: the value itself, so the writer keeps sharing it.
        // A view in it is unwrapped when the issue is next written (plain).
        return Reflect.set(object, key, views.target(value));
      },
      defineProperty(object, key, descriptor) {
        refuse(key);
        return Reflect.defineProperty(object, key, "value" in descriptor ? { ...descriptor, value: views.target(descriptor.value) } : descriptor);
      },
      deleteProperty(object, key) {
        refuse(key);
        return Reflect.deleteProperty(object, key);
      },
    });
    this.proxies.set(target, proxy);
    this.targets.set(proxy, target);
    return proxy;
  }

  // The object a view shows, or the value itself when it is not a view.
  target(value) {
    return this.targets.get(value) ?? value;
  }

  isView(value) {
    return this.targets.has(value);
  }

  written(id, key) {
    if (this.mode === "allow") return;
    const field = typeof key === "symbol" ? key.toString() : String(key);
    if (this.mode === "throw") {
      throw new TypeError(`${id}: "${field}" was changed outside the store; change an issue with store.update (docs/ledger-store.md)`);
    }
    const at = writer(new Error().stack);
    if (this.mode === "warn") {
      const place = at.replace(/:\d+\)?$/, "");
      if (warned.has(place)) return;
      warned.add(place);
      console.warn(`ledger: ${id} "${field}" was changed outside the store at ${at}; the change is kept (docs/ledger-store.md)`);
      return;
    }
    if (!this.log) return;
    try {
      appendFileSync(this.log, `${JSON.stringify({ issue: id, field, at })}\n`);
    } catch {
      // The record is a development aid; a write it cannot log still goes through.
    }
  }

  // A deep copy with no views in it. Plain JSON-like data only: the ledger
  // holds nothing else.
  plain(value) {
    const source = this.target(value);
    if (source === null || typeof source !== "object") return source;
    if (Array.isArray(source)) return source.map((item) => this.plain(item));
    const out = {};
    for (const key of Object.keys(source)) out[key] = this.plain(source[key]);
    return out;
  }
}

// Makes `target` hold what `source` holds. A list keeps its identity, and so
// do the objects in it (runs, history and the thread only grow), so a view of
// `issue.runs` taken before a change shows the run added by it. Any other
// object is replaced, as an assignment replaces it: a view of
// `issue.delegated` taken before shows the record as it was then.
export function assignDeep(target, source) {
  if (Array.isArray(target)) {
    target.length = source.length;
  } else {
    for (const key of Object.keys(target)) if (!(key in source)) delete target[key];
  }
  for (const key of Object.keys(source)) {
    const next = source[key];
    const current = target[key];
    const merge = Array.isArray(current) && Array.isArray(next)
      || (Array.isArray(target) && isObject(current) && isObject(next));
    if (merge) assignDeep(current, next);
    else target[key] = next;
  }
  return target;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// A write's promise, watched until something waits for it. A write nobody
// awaits runs on while its caller goes on as if it had happened: in `throw`
// the next turn of the event loop throws, naming where it was asked for; in
// `warn` and `record` that place is logged once, and a failure of the write
// is logged. Whoever awaits a write gets its failure; it is never left
// unhandled.
export function tracked(promise, mode) {
  promise.catch(() => {});
  if (mode === "allow") return promise;
  let waited = false;
  const stack = new Error().stack;
  setImmediate(() => {
    if (waited) return;
    const at = writer(stack);
    if (mode === "throw") throw new Error(`a ledger write asked for at ${at} is not awaited (docs/ledger-store.md)`);
    promise.catch((error) => console.warn(`ledger: a write asked for at ${at}, which nothing waited for, failed: ${error.message}`));
    const place = at.replace(/:\d+\)?$/, "");
    if (warned.has(`write ${place}`)) return;
    warned.add(`write ${place}`);
    console.warn(`ledger: a write asked for at ${at} is not awaited (docs/ledger-store.md)`);
  });
  return {
    then(resolve, reject) {
      waited = true;
      return promise.then(resolve, reject);
    },
    catch(reject) {
      waited = true;
      return promise.catch(reject);
    },
    finally(done) {
      waited = true;
      return promise.finally(done);
    },
  };
}
