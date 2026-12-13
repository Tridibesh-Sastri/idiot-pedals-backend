import { fakeRazorpay } from "./helpers/testEnv.js";

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import mongoose from "mongoose";

import app from "../src/app/app.js";
import config from "../src/config/config.js";
import userModel from "../src/models/user.model.js";
import productModel from "../src/models/product.model.js";
import orderModel from "../src/models/order.model.js";
import { releaseStockNow } from "../src/jobs/releaseExpiredStock.js";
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
let seq = 0;

const nextUser = async () => {
  seq += 1;
  const stamp = `${Date.now()}-${seq}`;
  const user = await userModel.create({
    name: `FlagOff User ${seq}`,
    email: `flagoff-user-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: String(9300000000 + seq),
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `flagoff-user-${stamp}@mailhost.test` }],
    passwordHash: "x",
    role: "customer",
  });
  const token = await accessTokenGenerator({
    userId: String(user._id),
    role: "customer",
  });
  return { user, token };
};

const createExistingPreorderFixture = async (userId, { rzpOrderId = null, stockReservedAt = new Date() } = {}) => {
  seq += 1;
  const product = await productModel.create({
    name: `FlagOff Pedal ${seq}`,
    slug: `flagoff-pedal-${seq}-${Date.now()}`,
    sku: `FOF-${Date.now()}-${seq}`,
    description: "Existing pre-order fixture while kill switch is off.",
    price: 2000,
    currency: "INR",
    stock: 0,
    reservedStock: 0,
    status: "out_of_stock",
    allowPreorder: true,
    preorderLimit: 10,
    preorderCount: 2,
    preorderEstimate: "Ships next month",
  });

  const order = await orderModel.create({
    orderNumber: `IP-FLAGOFF-${Date.now()}-${seq}`,
    userId,
    orderType: "preorder",
    preorder: { estimate: "Ships next month" },
    items: [
      {
        productId: product._id,
        name: product.name,
        sku: product.sku,
        quantity: 2,
        unitPrice: { amount: 2000, amountMinor: 200000, currency: "INR" },
        total: { amount: 4000, amountMinor: 400000, currency: "INR" },
        preorderEstimate: "Ships next month",
      },
    ],
    pricing: {
      subtotal: 4000,
      shipping: 0,
      discount: 0,
      total: 4000,
      currency: "INR",
      subtotalMinor: 400000,
      shippingMinor: 0,
      discountMinor: 0,
      totalMinor: 400000,
    },
    customer: { name: "Buyer", email: "buyer@mailhost.test", phone: "9876543210" },
    shippingAddress: {
      name: "Buyer",
      phone: "9876543210",
      addressLine1: "42 Fuzz St",
      city: "Kolkata",
      state: "WB",
      postalCode: "700001",
      country: "India",
    },
    payment: {
      method: "razorpay",
      status: "pending",
      ...(rzpOrderId ? { razorpayOrderId: rzpOrderId } : {}),
    },
    orderStatus: "pending",
    stockReservedAt,
  });

  return { product, order };
};

const postWebhook = async (eventId, event, payload) => {
  const raw = JSON.stringify({ event, payload });
  const signature = crypto
    .createHmac("sha256", config.RAZORPAY_WEBHOOK_SECRET)
    .update(raw)
    .digest("hex");

  const res = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": signature,
      "x-razorpay-event-id": eventId,
    },
    body: raw,
  });
  return { status: res.status, json: await res.json() };
};

before(async () => {
  assert.equal(config.PREORDER_ENABLED, false);
  await mongoose.connect(testMongoUri);
  await mongoose.connection.dropDatabase();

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

describe("Flag off (PREORDER_ENABLED=false): existing pre-orders still cancel, expire, and capture", () => {
  test("existing pending pre-order cancels and releases slot when flag is off", async () => {
    const { user, token } = await nextUser();
    const { product, order } = await createExistingPreorderFixture(user._id);

    const res = await fetch(`${baseUrl}/api/order/${order._id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);

    const prod = await productModel.findById(product._id).lean();
    assert.equal(prod.preorderCount, 0);
  });

  test("existing expired pre-order expires via cron and releases slot when flag is off", async () => {
    const { user } = await nextUser();
    const expiredAt = new Date(Date.now() - config.STOCK_RESERVATION_TTL_MS - 60_000);
    const { product } = await createExistingPreorderFixture(user._id, {
      stockReservedAt: expiredAt,
    });

    const released = await releaseStockNow();
    assert.equal(released, 1);

    const prod = await productModel.findById(product._id).lean();
    assert.equal(prod.preorderCount, 0);
  });

  test("existing pre-order captures via payment.captured webhook and keeps slot when flag is off", async () => {
    const { user } = await nextUser();
    const rzpOrderId = `order_flagoff_${Date.now()}`;
    const { product, order } = await createExistingPreorderFixture(user._id, { rzpOrderId });

    const wh = await postWebhook(`evt-flagoff-cap-${Date.now()}`, "payment.captured", {
      payment: {
        entity: {
          id: `pay_flagoff_${Date.now()}`,
          order_id: rzpOrderId,
          amount: 400000,
          currency: "INR",
          status: "captured",
        },
      },
    });
    assert.equal(wh.status, 200);

    const prod = await productModel.findById(product._id).lean();
    assert.equal(prod.stock, 0);
    assert.equal(prod.reservedStock, 0);
    assert.equal(prod.preorderCount, 2);

    const ord = await orderModel.findById(order._id).lean();
    assert.equal(ord.orderStatus, "fulfilled");
    assert.equal(ord.payment.status, "paid");
    assert.ok(ord.stockConsumedAt);
  });
});
