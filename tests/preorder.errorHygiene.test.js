import { fakeRazorpay } from "./helpers/testEnv.js";

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import app from "../src/app/app.js";

void fakeRazorpay;

let server;
let baseUrl;

const request = async (urlPath) => {
  const res = await fetch(`${baseUrl}${urlPath}`);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
};

before(async () => {
  const testApp = express();
  testApp.get("/__test/4xx-app-code", (_req, _res, next) => {
    const err = new Error("Consent needed");
    err.statusCode = 409;
    err.code = "PREORDER_ACK_REQUIRED";
    err.products = [{ productId: "1", name: "Pedal", estimate: "May" }];
    next(err);
  });
  testApp.get("/__test/4xx-mongo-num", (_req, _res, next) => {
    const err = new Error("Duplicate key");
    err.statusCode = 409;
    err.code = 11000;
    next(err);
  });
  testApp.get("/__test/5xx-error", (_req, _res, next) => {
    const err = new Error("DB blew up");
    err.statusCode = 503;
    err.code = "ECONNREFUSED";
    err.products = [{ secret: true }];
    next(err);
  });

  // Mount the real error handler from app.js by attaching test routes before the 404/error stack
  const errorLayer = app._router?.stack?.slice(-2) ?? app.router?.stack?.slice(-2);
  for (const layer of errorLayer) {
    testApp.use(layer.handle);
  }

  await new Promise((resolve) => {
    server = http.createServer(testApp);
    server.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server?.listening) {
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("Error response hygiene for code and products", () => {
  test("4xx app-defined string code and products are included", async () => {
    const res = await request("/__test/4xx-app-code");
    assert.equal(res.status, 409);
    assert.equal(res.json.code, "PREORDER_ACK_REQUIRED");
    assert.deepEqual(res.json.products, [{ productId: "1", name: "Pedal", estimate: "May" }]);
    assert.equal("stack" in res.json, false);
  });

  test("4xx numeric Mongo code (11000) is never exposed", async () => {
    const res = await request("/__test/4xx-mongo-num");
    assert.equal(res.status, 409);
    assert.equal("code" in res.json, false);
  });

  test("5xx never exposes code, products, or stack", async () => {
    const res = await request("/__test/5xx-error");
    assert.equal(res.status, 503);
    assert.equal("code" in res.json, false);
    assert.equal("products" in res.json, false);
    assert.equal("stack" in res.json, false);
  });
});
