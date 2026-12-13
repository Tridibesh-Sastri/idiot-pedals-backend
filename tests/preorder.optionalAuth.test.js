import { fakeRazorpay } from "./helpers/testEnv.js";

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

import app from "../src/app/app.js";
import config from "../src/config/config.js";
import userModel from "../src/models/user.model.js";
import productModel from "../src/models/product.model.js";
import { accessTokenGenerator } from "../src/utils/tokenManager.js";

void fakeRazorpay;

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
let expiredToken;
let activeProd;
let inactiveProd;

const request = async (urlPath, { authHeader } = {}) => {
  const headers = {};
  if (authHeader !== undefined) headers.Authorization = authHeader;

  const res = await fetch(`${baseUrl}${urlPath}`, { headers });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? JSON.parse(text) : null,
    cacheControl: res.headers.get("cache-control"),
    vary: res.headers.get("vary"),
  };
};

before(async () => {
  await mongoose.connect(testMongoUri);
  await mongoose.connection.dropDatabase();

  const stamp = Date.now();
  const admin = await userModel.create({
    name: "OptAuth Admin",
    email: `opt-admin-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: "9400000001",
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `opt-admin-${stamp}@mailhost.test` }],
    passwordHash: "x",
    role: "admin",
  });

  const customer = await userModel.create({
    name: "OptAuth Customer",
    email: `opt-cust-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: "9400000002",
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `opt-cust-${stamp}@mailhost.test` }],
    passwordHash: "x",
    role: "customer",
  });

  adminToken = await accessTokenGenerator({ userId: String(admin._id), role: "admin" });
  customerToken = await accessTokenGenerator({ userId: String(customer._id), role: "customer" });
  expiredToken = jwt.sign(
    { userId: String(admin._id), role: "admin" },
    config.ACCESS_TOKEN_SECRET,
    { algorithm: "HS256", expiresIn: -10, issuer: "idiot-pedals-api", audience: "idiot-pedals-client" }
  );

  activeProd = await productModel.create({
    name: "Active OptAuth Pedal",
    slug: `active-opt-${stamp}`,
    sku: `OPTA-${stamp}`,
    description: "Active product.",
    price: 2000,
    currency: "INR",
    stock: 5,
    status: "active",
  });

  inactiveProd = await productModel.create({
    name: "Inactive OptAuth Pedal",
    slug: `inactive-opt-${stamp}`,
    sku: `OPTI-${stamp}`,
    description: "Inactive product.",
    price: 2000,
    currency: "INR",
    stock: 0,
    status: "inactive",
  });

  await new Promise((resolve) => {
    server = http.createServer(app);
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
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe("Optional-auth safety on GET /api/products and GET /api/products/:id", () => {
  const nonAdminCases = [
    ["no token", undefined],
    ["malformed Bearer", "Bearer not-a-valid-jwt"],
    ["expired admin token", () => `Bearer ${expiredToken}`],
    ["valid non-admin token", () => `Bearer ${customerToken}`],
  ];

  for (const [label, headerOrFn] of nonAdminCases) {
    test(`${label}: behaves identically to anonymous (no inactive, public cache, Vary: Authorization)`, async () => {
      const authHeader = typeof headerOrFn === "function" ? headerOrFn() : headerOrFn;

      const listRes = await request("/api/products?limit=100", { authHeader });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.cacheControl, "public, max-age=30, stale-while-revalidate=60");
      assert.match(listRes.vary ?? "", /Authorization/i);
      const ids = listRes.json.data.products.map((p) => p._id);
      assert.equal(ids.includes(String(activeProd._id)), true);
      assert.equal(ids.includes(String(inactiveProd._id)), false);

      const inactiveFilterRes = await request("/api/products?status=inactive", { authHeader });
      assert.equal(inactiveFilterRes.status, 400);

      const activeDetail = await request(`/api/products/${activeProd._id}`, { authHeader });
      assert.equal(activeDetail.status, 200);
      assert.equal(activeDetail.cacheControl, "public, max-age=30, stale-while-revalidate=60");
      assert.match(activeDetail.vary ?? "", /Authorization/i);

      const inactiveDetail = await request(`/api/products/${inactiveProd._id}`, { authHeader });
      assert.equal(inactiveDetail.status, 404);
    });
  }

  test("valid admin token: sees inactive products with Cache-Control private, no-store and Vary: Authorization", async () => {
    const authHeader = `Bearer ${adminToken}`;

    const listRes = await request("/api/products?status=inactive&limit=100", { authHeader });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.cacheControl, "private, no-store");
    assert.match(listRes.vary ?? "", /Authorization/i);
    assert.equal(
      listRes.json.data.products.some((p) => p._id === String(inactiveProd._id)),
      true
    );

    const detailRes = await request(`/api/products/${inactiveProd._id}`, { authHeader });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.cacheControl, "private, no-store");
    assert.match(detailRes.vary ?? "", /Authorization/i);
  });
});
