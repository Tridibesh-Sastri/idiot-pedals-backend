import { fakeRazorpay } from "./helpers/preorderTestEnv.js";

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import mongoose from "mongoose";

import app from "../src/app/app.js";
import config from "../src/config/config.js";
import userModel from "../src/models/user.model.js";
import productModel from "../src/models/product.model.js";
import { serializePublicProduct } from "../src/services/product.service.js";
import { accessTokenGenerator } from "../src/utils/tokenManager.js";

void fakeRazorpay;

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const TEST_DB = "idiot-pedals-test";

const testMongoUri = (() => {
  const [base, query = ""] = config.MONGO_URI.split("?");
  const lastSlash = base.lastIndexOf("/");
  const withDb = base.slice(0, lastSlash + 1) + TEST_DB;
  return query ? `${withDb}?${query}` : withDb;
})();

let server;
let baseUrl;
let adminToken;
let customerToken;
let skuCounter = 0;

const request = async (urlPath, { method = "GET", body, token } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  return { status: res.status, json, text };
};

const productBody = (overrides = {}) => {
  skuCounter += 1;
  return {
    name: `Preorder Pedal ${skuCounter}`,
    slug: `preorder-pedal-${skuCounter}-${Date.now()}`,
    sku: `PRE-${Date.now()}-${skuCounter}`,
    description: "Pre-order test fixture product.",
    price: 2499,
    currency: "INR",
    stock: 0,
    status: "out_of_stock",
    ...overrides,
  };
};

before(async () => {
  await mongoose.connect(testMongoUri);
  await mongoose.connection.dropDatabase();

  const stamp = Date.now();
  const admin = await userModel.create({
    name: "Preorder Admin",
    email: `preorder-admin-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: String(9000000001),
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `preorder-admin-${stamp}@mailhost.test` }],
    passwordHash: "x",
    role: "admin",
  });

  adminToken = await accessTokenGenerator({
    userId: admin._id.toString(),
    role: "admin",
  });

  const customer = await userModel.create({
    name: "Preorder Customer",
    email: `preorder-customer-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: String(9000000002),
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `preorder-customer-${stamp}@mailhost.test` }],
    passwordHash: "x",
    role: "customer",
  });

  customerToken = await accessTokenGenerator({
    userId: customer._id.toString(),
    role: "customer",
  });

  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server?.listening) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe("Pre-booking Step 1: product model, admin API, public API", () => {
  test("POST /api/products accepts valid pre-order fields and rejects preorderCount", async () => {
    const valid = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({
        allowPreorder: true,
        preorderLimit: 10,
        preorderEstimate: "  Ships in 2 weeks  ",
      }),
    });

    assert.equal(valid.status, 201, valid.text);
    const created = valid.json.data.product;
    assert.equal(created.allowPreorder, true);
    assert.equal(created.preorderLimit, 10);
    assert.equal(created.preorderEstimate, "Ships in 2 weeks");
    assert.equal(created.preorderCount, 0);

    const withCount = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({ preorderCount: 5 }),
    });
    assert.equal(withCount.status, 400);

    const badLimitZero = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({ allowPreorder: true, preorderLimit: 0 }),
    });
    assert.equal(badLimitZero.status, 400);

    const badBool = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({ allowPreorder: "yes" }),
    });
    assert.equal(badBool.status, 400);

    const longEstimate = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({ preorderEstimate: "x".repeat(101) }),
    });
    assert.equal(longEstimate.status, 400);
  });

  test("existing stock/status invariants remain intact", async () => {
    const activeZeroStock = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({ status: "active", stock: 0, allowPreorder: true }),
    });
    assert.equal(activeZeroStock.status, 400);

    const outOfStockWithStock = await request("/api/products", {
      method: "POST",
      token: adminToken,
      body: productBody({ status: "out_of_stock", stock: 5, allowPreorder: true }),
    });
    assert.equal(outOfStockWithStock.status, 400);
  });

  test("PATCH /api/products/:id rejects preorderCount and rejects lowering limit below current preorderCount", async () => {
    const created = await productModel.create(
      productBody({
        allowPreorder: true,
        preorderLimit: 10,
        preorderCount: 4,
        preorderEstimate: "Ships May",
      })
    );

    const setCount = await request(`/api/products/${created._id}`, {
      method: "PATCH",
      token: adminToken,
      body: { preorderCount: 0 },
    });
    assert.equal(setCount.status, 400);

    const lowerTooMuch = await request(`/api/products/${created._id}`, {
      method: "PATCH",
      token: adminToken,
      body: { preorderLimit: 3 },
    });
    assert.equal(lowerTooMuch.status, 400);

    const equalToCount = await request(`/api/products/${created._id}`, {
      method: "PATCH",
      token: adminToken,
      body: { preorderLimit: 4 },
    });
    assert.equal(equalToCount.status, 200);
    assert.equal(equalToCount.json.data.product.preorderLimit, 4);

    const clearLimit = await request(`/api/products/${created._id}`, {
      method: "PATCH",
      token: adminToken,
      body: { preorderLimit: null },
    });
    assert.equal(clearLimit.status, 200);
    assert.equal(clearLimit.json.data.product.preorderLimit, null);
  });

  test("public API never leaks preorderCount or preorderLimit and gates preorderEstimate by preorderAvailable", async () => {
    const available = await productModel.create(
      productBody({
        allowPreorder: true,
        preorderLimit: 5,
        preorderCount: 2,
        preorderEstimate: "Ships in 14 days",
      })
    );

    const full = await productModel.create(
      productBody({
        allowPreorder: true,
        preorderLimit: 2,
        preorderCount: 2,
        preorderEstimate: "Should stay hidden",
      })
    );

    const detailAvail = await request(`/api/products/${available._id}`);
    assert.equal(detailAvail.status, 200);
    const pAvail = detailAvail.json.data.product;
    assert.equal("preorderCount" in pAvail, false);
    assert.equal("preorderLimit" in pAvail, false);
    assert.equal(pAvail.preorderAvailable, true);
    assert.equal(pAvail.preorderEstimate, "Ships in 14 days");

    const detailFull = await request(`/api/products/${full._id}`);
    assert.equal(detailFull.status, 200);
    const pFull = detailFull.json.data.product;
    assert.equal("preorderCount" in pFull, false);
    assert.equal("preorderLimit" in pFull, false);
    assert.equal(pFull.preorderAvailable, false);
    assert.equal("preorderEstimate" in pFull, false);
  });

  test("old documents lacking pre-order fields behave as false / null / '' / 0", async () => {
    skuCounter += 1;
    const rawInsert = await productModel.collection.insertOne({
      name: "Legacy Pedal",
      slug: `legacy-pedal-${skuCounter}-${Date.now()}`,
      sku: `LEG-${Date.now()}-${skuCounter}`,
      description: "Pre-migration document.",
      price: 1999,
      currency: "INR",
      stock: 0,
      reservedStock: 0,
      status: "out_of_stock",
      images: [],
      audio: [],
      specifications: {},
    });

    const detail = await request(`/api/products/${rawInsert.insertedId}`);
    assert.equal(detail.status, 200);
    const prod = detail.json.data.product;
    assert.equal(prod.allowPreorder, false);
    assert.equal(prod.preorderAvailable, false);
    assert.equal("preorderCount" in prod, false);
    assert.equal("preorderLimit" in prod, false);
    assert.equal("preorderEstimate" in prod, false);
  });

  test("GET /api/products status filter accepts comma-separated enum values, rejects unknown, and never returns inactive for active,out_of_stock", async () => {
    const activeProd = await productModel.create(
      productBody({ status: "active", stock: 5 })
    );
    const oosProd = await productModel.create(
      productBody({ status: "out_of_stock", stock: 0, allowPreorder: true })
    );
    const inactiveProd = await productModel.create(
      productBody({ status: "inactive", stock: 0 })
    );

    const multi = await request("/api/products?status=active,out_of_stock&limit=100");
    assert.equal(multi.status, 200);
    const ids = multi.json.data.products.map((p) => p._id);
    assert.equal(ids.includes(String(activeProd._id)), true);
    assert.equal(ids.includes(String(oosProd._id)), true);
    assert.equal(ids.includes(String(inactiveProd._id)), false);

    // Public / non-admin omitting status receives active + out_of_stock only (never inactive)
    const noStatusPublic = await request("/api/products?limit=100");
    assert.equal(noStatusPublic.status, 200);
    const noStatusIds = noStatusPublic.json.data.products.map((p) => p._id);
    assert.equal(noStatusIds.includes(String(activeProd._id)), true);
    assert.equal(noStatusIds.includes(String(oosProd._id)), true);
    assert.equal(noStatusIds.includes(String(inactiveProd._id)), false);

    // Public / non-admin requesting status=inactive or active,inactive -> 400
    const inactivePublic = await request("/api/products?status=inactive&limit=100");
    assert.equal(inactivePublic.status, 400);

    const inactiveCustomer = await request("/api/products?status=inactive&limit=100", {
      token: customerToken,
    });
    assert.equal(inactiveCustomer.status, 400);

    const mixedInactiveCustomer = await request("/api/products?status=active,inactive&limit=100", {
      token: customerToken,
    });
    assert.equal(mixedInactiveCustomer.status, 400);

    // Admin requesting status=inactive -> 200
    const inactiveAdmin = await request("/api/products?status=inactive&limit=100", {
      token: adminToken,
    });
    assert.equal(inactiveAdmin.status, 200);
    assert.equal(
      inactiveAdmin.json.data.products.some((p) => p._id === String(inactiveProd._id)),
      true
    );

    // GET :id of an inactive product -> 404 for public & non-admin, 200 for admin
    const detailPublic = await request(`/api/products/${inactiveProd._id}`);
    assert.equal(detailPublic.status, 404);

    const detailCustomer = await request(`/api/products/${inactiveProd._id}`, {
      token: customerToken,
    });
    assert.equal(detailCustomer.status, 404);

    const detailAdmin = await request(`/api/products/${inactiveProd._id}`, {
      token: adminToken,
    });
    assert.equal(detailAdmin.status, 200);

    const badMulti = await request("/api/products?status=active,unknown");
    assert.equal(badMulti.status, 400);

    const trailingComma = await request("/api/products?status=active,");
    assert.equal(trailingComma.status, 400);
  });

  test("PREORDER_ENABLED=false forces preorderAvailable=false in public serializer and config defaults to false", async () => {
    const configUrl = pathToFileURL(path.resolve(here, "../src/config/config.js")).href;
    const serviceUrl = pathToFileURL(path.resolve(here, "../src/services/product.service.js")).href;

    const script = `
      import config from ${JSON.stringify(configUrl)};
      import { serializePublicProduct } from ${JSON.stringify(serviceUrl)};
      const out = serializePublicProduct({
        _id: "1",
        status: "out_of_stock",
        allowPreorder: true,
        preorderLimit: 10,
        preorderCount: 0,
        preorderEstimate: "Ships soon",
      });
      console.log(JSON.stringify({ enabled: config.PREORDER_ENABLED, out }));
    `;

    const env = { ...process.env, PREORDER_ENABLED: "false" };

    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.resolve(here, ".."),
      env,
    });

    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.enabled, false);
    assert.equal(parsed.out.preorderAvailable, false);
    assert.equal("preorderEstimate" in parsed.out, false);
    assert.equal("preorderCount" in parsed.out, false);
    assert.equal("preorderLimit" in parsed.out, false);
  });
});
