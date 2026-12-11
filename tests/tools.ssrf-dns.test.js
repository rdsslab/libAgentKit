import test from "node:test";
import assert from "node:assert/strict";

import { guardedFetch, isPrivateHost, SsrfBlockedError } from "../tools/shared/ssrf-guard.js";

/**
 * El guard literal no basta: `127.0.0.1.nip.io`, `localtest.me` y `*.sslip.io`
 * son nombres públicos que resuelven a loopback (comprobado con un servidor
 * local real). `guardedFetch` resuelve ahora antes de cada salto. Estos tests
 * inyectan el resolutor para no depender de DNS en la suite.
 */

const okResponse = () => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "text/plain" }),
  body: null,
});

const resolverReturning = (addresses, spy = {}) => async (hostname, options) => {
  spy.hostname = hostname;
  spy.options = options;
  if (addresses instanceof Error) throw addresses;
  return addresses;
};

test("ssrf-guard: un nombre que resuelve a loopback se rechaza", async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return okResponse(); };
  await assert.rejects(
    () => guardedFetch("http://internal.example/x", {
      fetchImpl,
      lookup: resolverReturning([{ address: "127.0.0.1", family: 4 }]),
      timeoutMs: 1000,
    }),
    (error) => {
      assert.ok(error instanceof SsrfBlockedError);
      assert.equal(error.code, "SSRF_BLOCKED");
      assert.match(error.message, /resolves to 127\.0\.0\.1/);
      return true;
    },
  );
  assert.equal(fetched, 0, "no debe llegarse a la red");
});

test("ssrf-guard: basta UNA dirección privada entre varias públicas", async () => {
  const fetchImpl = async () => okResponse();
  await assert.rejects(
    () => guardedFetch("http://mixed.example/x", {
      fetchImpl,
      lookup: resolverReturning([
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ]),
    }),
    /SSRF guard/,
  );
});

test("ssrf-guard: metadata link-local por DNS también se rechaza", async () => {
  const fetchImpl = async () => okResponse();
  for (const address of ["169.254.169.254", "::1", "fd00::1", "fe80::1", "100.64.0.1"]) {
    await assert.rejects(
      () => guardedFetch("http://cloud.example/latest/meta-data", {
        fetchImpl,
        lookup: resolverReturning([{ address, family: address.includes(":") ? 6 : 4 }]),
      }),
      /SSRF guard/,
      `debe bloquear ${address}`,
    );
  }
});

test("ssrf-guard: un nombre que resuelve a una IP pública pasa", async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return okResponse(); };
  const result = await guardedFetch("http://public.example/x", {
    fetchImpl,
    lookup: resolverReturning([{ address: "93.184.216.34", family: 4 }]),
  });
  assert.equal(result.status, 200);
  assert.equal(fetched, 1);
});

test("ssrf-guard: el fallo de resolución no bloquea (el transporte fallará igual)", async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return okResponse(); };
  const enotfound = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  await guardedFetch("http://offline.example/x", { fetchImpl, lookup: resolverReturning(enotfound) });
  assert.equal(fetched, 1);
});

test("ssrf-guard: cada salto de redirección se resuelve de nuevo", async () => {
  const seen = [];
  const lookup = async (hostname) => {
    seen.push(hostname);
    if (hostname === "evil.example") return [{ address: "127.0.0.1", family: 4 }];
    return [{ address: "93.184.216.34", family: 4 }];
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 302,
    headers: new Headers({ location: "http://evil.example/steal" }),
    body: null,
  });
  await assert.rejects(() => guardedFetch("http://start.example/x", { fetchImpl, lookup }), /SSRF guard/);
  assert.deepEqual(seen, ["start.example", "evil.example"]);
});

test("ssrf-guard: allowPrivateNetwork salta la resolución (opt-in explícito)", async () => {
  let asked = 0;
  const lookup = async () => { asked += 1; return [{ address: "127.0.0.1", family: 4 }]; };
  const result = await guardedFetch("http://internal.corp/x", {
    fetchImpl: async () => okResponse(),
    lookup,
    allowPrivateNetwork: true,
  });
  assert.equal(result.status, 200);
  assert.equal(asked, 0);
});

test("ssrf-guard: un literal privado no consulta el resolutor", async () => {
  let asked = 0;
  const lookup = async () => { asked += 1; return [{ address: "93.184.216.34", family: 4 }]; };
  await assert.rejects(
    () => guardedFetch("http://[::ffff:127.0.0.1]:9/x", { fetchImpl: async () => okResponse(), lookup }),
    /SSRF guard/,
  );
  assert.equal(asked, 0);
});

test("ssrf-guard: una URL inválida da SSRF_BLOCKED, no ERR_INVALID_URL", async () => {
  for (const bad of ["no es una url", "ht!tp://x", ""]) {
    await assert.rejects(
      () => guardedFetch(bad, { fetchImpl: async () => okResponse() }),
      (error) => {
        assert.equal(error.code, "SSRF_BLOCKED", `entrada ${JSON.stringify(bad)}`);
        return true;
      },
    );
  }
});

test("ssrf-guard: isPrivateHost sigue tratando las formas cortas como privadas", () => {
  // El WHATWG URL ya normaliza 127.1 / 0x7f.1 / 2130706433 a 127.0.0.1 antes de
  // llegar aquí; el test fija ese contrato.
  for (const value of ["127.1", "0x7f.1", "2130706433", "0177.1", "127.0.0.1."]) {
    assert.equal(isPrivateHost(new URL(`http://${value}/`).hostname), true, value);
  }
});
