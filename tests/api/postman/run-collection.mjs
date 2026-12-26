import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const args = process.argv.slice(2);
let collectionArg = "tests/api/postman/pulsecommerce.postman_collection.json";
const envOverrides = new Map();

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--env-var" && i + 1 < args.length) {
    const pair = args[++i];
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) envOverrides.set(pair.slice(0, eqIdx), pair.slice(eqIdx + 1));
  } else if (arg.startsWith("--env-var=")) {
    const pair = arg.slice("--env-var=".length);
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) envOverrides.set(pair.slice(0, eqIdx), pair.slice(eqIdx + 1));
  } else if (!arg.startsWith("-")) {
    collectionArg = arg;
  }
}

const collectionPath = path.resolve(process.cwd(), collectionArg);
const collection = JSON.parse(fs.readFileSync(collectionPath, "utf8"));

const vars = new Map();
for (const entry of collection.variable ?? []) {
  if (entry?.key) vars.set(entry.key, String(entry.value ?? ""));
}
if (process.env.SANDBOX_URL) {
  vars.set("baseUrl", process.env.SANDBOX_URL);
}
for (const [k, v] of envOverrides.entries()) {
  vars.set(k, v);
}

function interpolate(value) {
  return String(value ?? "").replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, key) =>
    vars.has(key) ? String(vars.get(key)) : `{{${key}}}`
  );
}

function resolveUrl(urlField) {
  if (typeof urlField === "string") return interpolate(urlField);
  if (urlField && typeof urlField.raw === "string") return interpolate(urlField.raw);
  throw new Error("Formato de URL nao suportado na collection Postman.");
}

function flattenItems(items, prefix = "") {
  const out = [];
  for (const item of items ?? []) {
    const label = prefix ? `${prefix} / ${item.name}` : item.name;
    if (Array.isArray(item.item)) {
      out.push(...flattenItems(item.item, label));
    } else if (item.request) {
      out.push({ ...item, _label: label });
    }
  }
  return out;
}

function createExpect(actual) {
  const to = {
    eql(expected) {
      assert.deepStrictEqual(actual, expected);
    },
    equal(expected) {
      assert.strictEqual(actual, expected);
    },
    include(expected) {
      const ok =
        typeof actual === "string" || Array.isArray(actual)
          ? actual.includes(expected)
          : false;
      assert.ok(ok, `Expected ${JSON.stringify(actual)} to include ${JSON.stringify(expected)}`);
    },
    be: {
      a(typeName) {
        const expectedType = String(typeName).toLowerCase();
        if (expectedType === "array") {
          assert.ok(Array.isArray(actual), `Expected array, got ${typeof actual}`);
        } else {
          assert.strictEqual(
            typeof actual,
            expectedType,
            `Expected type '${expectedType}', got '${typeof actual}'`
          );
        }
      },
      an(typeName) {
        to.be.a(typeName);
      },
      above(n) {
        assert.ok(actual > n, `Expected ${actual} to be above ${n}`);
      },
      below(n) {
        assert.ok(actual < n, `Expected ${actual} to be below ${n}`);
      },
      get ok() {
        assert.ok(actual, `Expected ${JSON.stringify(actual)} to be truthy`);
        return true;
      },
    },
  };
  return { to };
}

const varStore = {
  get: (key) => vars.get(key),
  set: (key, val) => vars.set(key, String(val ?? "")),
  has: (key) => vars.has(key),
};

const items = flattenItems(collection.item);
let totalAssertions = 0;
let passedAssertions = 0;
let failedAssertions = 0;

console.log(`\nPostman Collection Runner (Native Node.js) :: ${collection.info?.name ?? path.basename(collectionPath)}`);
console.log(`Target baseUrl: ${vars.get("baseUrl") ?? "(not set)"}\n`);

for (const item of items) {
  const method = String(item.request.method ?? "GET").toUpperCase();
  const url = resolveUrl(item.request.url);
  const headers = {};
  for (const h of item.request.header ?? []) {
    if (!h?.disabled && h?.key) {
      headers[h.key] = interpolate(h.value ?? "");
    }
  }

  let body;
  if (method !== "GET" && method !== "HEAD" && item.request.body?.mode === "raw") {
    body = interpolate(item.request.body.raw ?? "");
  }

  const startedAt = performance.now();
  const res = await fetch(url, { method, headers, body });
  const elapsedMs = Math.round(performance.now() - startedAt);
  const rawText = await res.text();
  let parsedJson;

  console.log(`-> ${item._label} [${method} ${url}] HTTP ${res.status} (${elapsedMs}ms)`);

  const pm = {
    test(testName, fn) {
      totalAssertions++;
      try {
        fn();
        passedAssertions++;
        console.log(`   [PASS] ${testName}`);
      } catch (err) {
        failedAssertions++;
        console.error(`   [FAIL] ${testName} :: ${err.message}`);
      }
    },
    expect: createExpect,
    collectionVariables: varStore,
    environment: varStore,
    variables: varStore,
    response: {
      code: res.status,
      status: res.statusText,
      text: () => rawText,
      json: () => {
        if (parsedJson === undefined) parsedJson = JSON.parse(rawText);
        return parsedJson;
      },
      to: {
        have: {
          status(expected) {
            assert.strictEqual(
              res.status,
              expected,
              `Expected HTTP ${expected}, got HTTP ${res.status}`
            );
          },
        },
      },
    },
  };

  for (const ev of item.event ?? []) {
    if (ev?.listen === "test" && Array.isArray(ev?.script?.exec)) {
      const scriptCode = ev.script.exec.join("\n");
      try {
        vm.runInNewContext(scriptCode, { pm, console }, { timeout: 5000 });
      } catch (err) {
        failedAssertions++;
        console.error(`   [FAIL] Test script error :: ${err.message}`);
      }
    }
  }
}

console.log(`\nSummary: ${items.length} requests | ${passedAssertions}/${totalAssertions} assertions passed | ${failedAssertions} failed\n`);
if (failedAssertions > 0) process.exit(1);