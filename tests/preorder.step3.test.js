import { fakeRazorpay } from "./helpers/preorderTestEnv.js";

import { after, before, describe, mock, test } from "node:test";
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
import orderModel from "../src/models/order.model.js";
import { accessTokenGenerator } from "../src/utils/tokenManager.js";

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
let seq = 0;

const nextUser = async () => {
  seq += 1;
  const stamp = `${Date.now()}-${seq}`;
  const user = await userModel.create({
    name: `Preorder User ${seq}`,
    email: `pre-user-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: String(9100000000 + seq),
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `pre-user-${stamp}@mailhost.test` }],
    passwordHash: "x",
    role: "customer",
  });
  const token = await accessTokenGenerator({
    userId: String(user._id),
    role: "customer",
  });
  return { user, token };
};

const createProduct = async (overrides = {}) => {
  seq += 1;
  return productModel.create({
    name: `Pedal ${seq}`,
    slug: `pedal-${seq}-${Date.now()}`,
    sku: `PDL-${Date.now()}-${seq}`,
    description: "Step 3 test product.",
    price: 2999,
    currency: "INR",
    stock: 0,
    reservedStock: 0,
    status: "out_of_stock",
    allowPreorder: true,
    preorderLimit: null,
    preorderEstimate: "Ships in 3 weeks",
    ...overrides,
  });
};

const orderPayload = (items, overrides = {}) => ({
  items,
  paymentMethod: "razorpay",
  acknowledgePreorder: true,
  customer: {
    name: "Test Buyer",
    email: "buyer@mailhost.test",
    phone: "9876543210",
  },
  shippingAddress: {
    name: "Test Buyer",
    phone: "9876543210",
    addressLine1: "42 Fuzz Lane",
    city: "Kolkata",
    state: "WB",
    postalCode: "700001",
    country: "India",
  },
  ...overrides,
});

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

before(async () => {
  await mongoose.connect(testMongoUri);
  await mongoose.connection.dropDatabase();
  fakeRazorpay.reset();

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

describe("Pre-booking Step 3: createOrder and validators", () => {
  test("happy path: pre-order holds slot, leaves stock untouched, stores snapshot, and creates Razorpay order in paise", async () => {
    const { token } = await nextUser();
    const product = await createProduct({
      price: 2999,
      preorderLimit: 10,
      preorderEstimate: "Ships June 15",
    });

    const created = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload([{ productId: String(product._id), quantity: 2 }]),
    });

    assert.equal(created.status, 201, created.text);
    const order = created.json.order;
    assert.equal(order.orderType, "preorder");
    assert.deepEqual(order.preorder, { estimate: "Ships June 15" });
    assert.equal(order.pricing.totalMinor, 599800);

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.stock, 0);
    assert.equal(reloaded.reservedStock, 0);
    assert.equal(reloaded.preorderCount, 2);

    const payRes = await request("/api/payments/razorpay/create", {
      method: "POST",
      token,
      body: { orderId: order._id },
    });
    assert.equal(payRes.status, 200, payRes.text);
    assert.equal(payRes.json.payment.amount, 599800);
  });

  test("PREORDER_ENABLED=false rejects out-of-stock pre-orderable product with existing 409 error", async () => {
    const product = await createProduct();
    const env = { ...process.env, PREORDER_ENABLED: "false" };

    const serviceUrl = pathToFileURL(path.resolve(here, "../src/services/order.service.js")).href;
    const mongooseUrl = pathToFileURL(path.resolve(here, "../node_modules/mongoose/index.js")).href;
    const script = `
      import mongoose from ${JSON.stringify(mongooseUrl)};
      import { createOrder } from ${JSON.stringify(serviceUrl)};
      await mongoose.connect(${JSON.stringify(testMongoUri)});
      try {
        await createOrder({
          userId: new mongoose.Types.ObjectId(),
          items: [{ productId: ${JSON.stringify(String(product._id))}, quantity: 1 }],
          paymentMethod: "razorpay",
          acknowledgePreorder: true,
          customer: { name: "A", email: "a@mailhost.test", phone: "9876543210" },
          shippingAddress: { name: "A", phone: "9876543210", addressLine1: "X", city: "Y", state: "Z", postalCode: "700001", country: "India" },
        });
        console.log(JSON.stringify({ ok: true }));
      } catch (err) {
        console.log(JSON.stringify({ ok: false, statusCode: err.statusCode, message: err.message, code: err.code ?? null }));
      } finally {
        await mongoose.disconnect();
      }
    `;

    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.resolve(here, ".."),
      env,
    });

    const out = JSON.parse(stdout.trim());
    assert.equal(out.ok, false);
    assert.equal(out.statusCode, 409);
    assert.match(out.message, /not available for purchase/);
  });

  test("rejects missing acknowledgePreorder (409 PREORDER_ACK_REQUIRED) with product names and estimates", async () => {
    const { token } = await nextUser();
    const product = await createProduct({
      name: "Fuzz Prototype",
      preorderEstimate: "Batch 2 - July",
    });

    const res = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload(
        [{ productId: String(product._id), quantity: 1 }],
        { acknowledgePreorder: false }
      ),
    });

    assert.equal(res.status, 409);
    assert.equal(res.json.code, "PREORDER_ACK_REQUIRED");
    assert.match(res.json.message, /Fuzz Prototype/);
    assert.match(res.json.message, /Batch 2 - July/);
  });

  test("rejects COD on pre-order (400 PREORDER_REQUIRES_PREPAYMENT)", async () => {
    const { token } = await nextUser();
    const product = await createProduct();

    const res = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload(
        [{ productId: String(product._id), quantity: 1 }],
        { paymentMethod: "cod" }
      ),
    });

    assert.equal(res.status, 400);
    assert.equal(res.json.code, "PREORDER_REQUIRES_PREPAYMENT");
  });

  test("rejects mixing standard and pre-order items (409 MIXED_CART_NOT_ALLOWED)", async () => {
    const { token } = await nextUser();
    const standard = await createProduct({
      status: "active",
      stock: 5,
      allowPreorder: false,
    });
    const preorder = await createProduct();

    const res = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload([
        { productId: String(standard._id), quantity: 1 },
        { productId: String(preorder._id), quantity: 1 },
      ]),
    });

    assert.equal(res.status, 409);
    assert.equal(res.json.code, "MIXED_CART_NOT_ALLOWED");
  });

  test("rejects allowPreorder=false, limit reached, and qty over PREORDER_MAX_QTY_PER_LINE", async () => {
    const { token } = await nextUser();
    const noPre = await createProduct({ allowPreorder: false });
    const full = await createProduct({ preorderLimit: 2, preorderCount: 2 });
    const open = await createProduct({ preorderLimit: 20 });

    const r1 = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload([{ productId: String(noPre._id), quantity: 1 }]),
    });
    assert.equal(r1.status, 409);

    const r2 = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload([{ productId: String(full._id), quantity: 1 }]),
    });
    assert.equal(r2.status, 409);
    assert.equal(r2.json.code, "PREORDER_UNAVAILABLE");

    const r3 = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload([{ productId: String(open._id), quantity: 6 }]),
    });
    assert.equal(r3.status, 400);
    assert.equal(r3.json.code, "PREORDER_QTY_EXCEEDED");
  });

  test("multi-line partial failure rolls back earlier pre-order slot increments", async () => {
    const { token } = await nextUser();
    const first = await createProduct({ preorderLimit: 5, preorderCount: 0 });
    const second = await createProduct({ preorderLimit: 2, preorderCount: 1 });

    // Force race between classification and hold by making second full right before hold,
    // or request qty 2 when 1 remains (classified as 409 before hold; to test rollback IN hold,
    // simulate concurrent hold via reservePreorderSlots/createOrder):
    await productModel.updateOne({ _id: second._id }, { $set: { preorderLimit: 5 } });
    // Now classification sees 1/5 available for qty 2, but we lower limit via DB right as createOrder runs?
    // Even simpler: use a pre-hook or concurrent promise! Let's race two orders where one takes second's last slot.
    const { token: token2 } = await nextUser();
    await productModel.updateOne({ _id: second._id }, { $set: { preorderLimit: 2, preorderCount: 0 } });

    const [a, b] = await Promise.all([
      request("/api/order", {
        method: "POST",
        token,
        body: orderPayload([
          { productId: String(first._id), quantity: 2 },
          { productId: String(second._id), quantity: 2 },
        ]),
      }),
      request("/api/order", {
        method: "POST",
        token: token2,
        body: orderPayload([
          { productId: String(first._id), quantity: 2 },
          { productId: String(second._id), quantity: 2 },
        ]),
      }),
    ]);

    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    const firstReloaded = await productModel.findById(first._id).lean();
    const secondReloaded = await productModel.findById(second._id).lean();
    assert.equal(firstReloaded.preorderCount, 2);
    assert.equal(secondReloaded.preorderCount, 2);
  });

  test("open-order reuse works for identical pending pre-order and superseding releases old hold", async () => {
    const { token } = await nextUser();
    const preProd = await createProduct({ preorderLimit: 10 });
    const stdProd = await createProduct({ status: "active", stock: 5, allowPreorder: false });

    const body1 = orderPayload([{ productId: String(preProd._id), quantity: 2 }]);
    const r1 = await request("/api/order", { method: "POST", token, body: body1 });
    assert.equal(r1.status, 201);

    const r2 = await request("/api/order", { method: "POST", token, body: body1 });
    assert.equal(r2.status, 201);
    assert.equal(r2.json.order._id, r1.json.order._id);

    let reloadedPre = await productModel.findById(preProd._id).lean();
    assert.equal(reloadedPre.preorderCount, 2);

    // Supersede with a standard order -> never reuses across orderType, releases pre-order slot!
    const bodyStd = orderPayload([{ productId: String(stdProd._id), quantity: 1 }], {
      acknowledgePreorder: false,
    });
    const r3 = await request("/api/order", { method: "POST", token, body: bodyStd });
    assert.equal(r3.status, 201);
    assert.equal(r3.json.order.orderType, "standard");

    reloadedPre = await productModel.findById(preProd._id).lean();
    const reloadedStd = await productModel.findById(stdProd._id).lean();
    assert.equal(reloadedPre.preorderCount, 0);
    assert.equal(reloadedStd.reservedStock, 1);
  });

  test("product flipped to active between classification and slot hold returns clean 409, never 500", async () => {
    const { token } = await nextUser();
    const product = await createProduct({ preorderLimit: 10 });

    const origFind = productModel.find.bind(productModel);
    const stub = mock.method(productModel, "find", (filter, ...rest) => {
      const q = origFind(filter, ...rest);
      const origLean = q.lean.bind(q);
      q.lean = async () => {
        const docs = await origLean();
        await productModel.updateOne(
          { _id: product._id },
          { $set: { status: "active", stock: 5 } }
        );
        return docs;
      };
      return q;
    });

    try {
      const res = await request("/api/order", {
        method: "POST",
        token,
        body: orderPayload([{ productId: String(product._id), quantity: 1 }]),
      });

      assert.equal(res.status, 409);
      assert.equal(res.json.code, "PREORDER_UNAVAILABLE");
    } finally {
      stub.mock.restore();
    }
  });

  test("standard COD order path remains unchanged", async () => {
    const { token } = await nextUser();
    const stdProd = await createProduct({ status: "active", stock: 5, allowPreorder: false });

    const res = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload([{ productId: String(stdProd._id), quantity: 1 }], {
        paymentMethod: "cod",
        acknowledgePreorder: undefined,
      }),
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.order.orderType, "standard");
    assert.equal(res.json.order.payment.method, "cod");
  });

  test("duplicate productId lines are merged: 10 lines of qty 5 for pre-order hits PREORDER_QTY_EXCEEDED", async () => {
    const { token } = await nextUser();
    const product = await createProduct({ preorderLimit: 100, preorderCount: 0 });
    const items = Array.from({ length: 10 }, () => ({
      productId: String(product._id),
      quantity: 5,
    }));

    const res = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload(items),
    });

    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.code, "PREORDER_QTY_EXCEEDED");

    const fresh = await productModel.findById(product._id).lean();
    assert.equal(fresh.preorderCount, 0);
  });

  test("duplicate productId lines on standard product merge quantities and sameItems reuse works", async () => {
    const { token } = await nextUser();
    const stdProd = await createProduct({ status: "active", stock: 10, allowPreorder: false });

    const first = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload(
        [
          { productId: String(stdProd._id), quantity: 2 },
          { productId: String(stdProd._id), quantity: 3 },
        ],
        { acknowledgePreorder: undefined }
      ),
    });

    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.order.items.length, 1);
    assert.equal(first.json.order.items[0].quantity, 5);

    const afterFirst = await productModel.findById(stdProd._id).lean();
    assert.equal(afterFirst.reservedStock, 5);

    // Retry with single merged line reuses the same open order
    const retryMerged = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload(
        [{ productId: String(stdProd._id), quantity: 5 }],
        { acknowledgePreorder: undefined }
      ),
    });
    assert.equal(retryMerged.status, 201, retryMerged.text);
    assert.equal(retryMerged.json.order._id, first.json.order._id);
    assert.equal(retryMerged.json.order.reused, true);

    // Retry with duplicate lines also reuses the same open order
    const retryDup = await request("/api/order", {
      method: "POST",
      token,
      body: orderPayload(
        [
          { productId: String(stdProd._id), quantity: 1 },
          { productId: String(stdProd._id), quantity: 4 },
        ],
        { acknowledgePreorder: undefined }
      ),
    });
    assert.equal(retryDup.status, 201, retryDup.text);
    assert.equal(retryDup.json.order._id, first.json.order._id);
    assert.equal(retryDup.json.order.reused, true);

    const afterRetries = await productModel.findById(stdProd._id).lean();
    assert.equal(afterRetries.reservedStock, 5);
  });
});
