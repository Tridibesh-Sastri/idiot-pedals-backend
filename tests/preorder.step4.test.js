import { fakeRazorpay } from "./helpers/preorderTestEnv.js";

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
import {
  clearSentMessages,
  getSentMessagesOfKind,
} from "../src/services/mailer.service.js";
import { accessTokenGenerator } from "../src/utils/tokenManager.js";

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
    name: `Lifecycle User ${seq}`,
    email: `life-user-${stamp}@mailhost.test`,
    emailVerified: true,
    phone: String(9200000000 + seq),
    phoneVerified: false,
    authProviders: [{ provider: "email", providerId: `life-user-${stamp}@mailhost.test` }],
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
    name: `Lifecycle Pedal ${seq}`,
    slug: `lifecycle-pedal-${seq}-${Date.now()}`,
    sku: `LFC-${Date.now()}-${seq}`,
    description: "Step 4 lifecycle test product.",
    price: 3000,
    currency: "INR",
    stock: 0,
    reservedStock: 0,
    status: "out_of_stock",
    allowPreorder: true,
    preorderLimit: 10,
    preorderEstimate: "Ships in 3 weeks",
    ...overrides,
  });
};

const request = async (urlPath, { method = "GET", body, token, headers: extraHeaders = {} } = {}) => {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const rawBody =
    body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: rawBody,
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

const postWebhook = async (eventId, event, payload) => {
  const raw = JSON.stringify({ event, payload });
  const signature = crypto
    .createHmac("sha256", config.RAZORPAY_WEBHOOK_SECRET)
    .update(raw)
    .digest("hex");

  return request("/api/webhooks/razorpay", {
    method: "POST",
    body: raw,
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": signature,
      "x-razorpay-event-id": eventId,
    },
  });
};

const createPreorderAndRazorpayOrder = async (token, product, quantity = 2) => {
  const orderRes = await request("/api/order", {
    method: "POST",
    token,
    body: {
      items: [{ productId: String(product._id), quantity }],
      paymentMethod: "razorpay",
      acknowledgePreorder: true,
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
    },
  });
  assert.equal(orderRes.status, 201, orderRes.text);
  const order = orderRes.json.order;

  const payRes = await request("/api/payments/razorpay/create", {
    method: "POST",
    token,
    body: { orderId: order._id },
  });
  assert.equal(payRes.status, 200, payRes.text);

  return { order, razorpayOrderId: payRes.json.payment.razorpayOrderId };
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

describe("Pre-booking Step 4: lifecycle, webhook, email, concurrency", () => {
  test("cancel of pending pre-order releases slot once", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order } = await createPreorderAndRazorpayOrder(token, product, 2);

    const cancel1 = await request(`/api/order/${order._id}/cancel`, { method: "POST", token });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.json.data.order.orderStatus, "cancelled");

    const cancel2 = await request(`/api/order/${order._id}/cancel`, { method: "POST", token });
    assert.equal(cancel2.status, 200);

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.preorderCount, 0);
    assert.equal(reloaded.stock, 0);
  });

  test("cron expiry on unpaid pre-order releases slot once", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order } = await createPreorderAndRazorpayOrder(token, product, 2);

    const expiredAt = new Date(Date.now() - config.STOCK_RESERVATION_TTL_MS - 60_000);
    await orderModel.updateOne({ _id: order._id }, { $set: { stockReservedAt: expiredAt } });

    const released = await releaseStockNow();
    assert.equal(released, 1);

    const releasedAgain = await releaseStockNow();
    assert.equal(releasedAgain, 0);

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.preorderCount, 0);
  });

  test("payment.failed webhook on unpaid pre-order releases slot once", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    const wh = await postWebhook(`evt-fail-${Date.now()}`, "payment.failed", {
      payment: {
        entity: {
          id: `pay_fail_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "failed",
        },
      },
    });
    assert.equal(wh.status, 200);

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.preorderCount, 0);

    const reloadedOrder = await orderModel.findById(order._id).lean();
    assert.equal(reloadedOrder.orderStatus, "cancelled");
    assert.equal(reloadedOrder.payment.status, "failed");
  });

  test("payment.captured finalises slot without moving stock, duplicate webhook is a no-op, and admin email has [PRE-BOOK] + estimate", async () => {
    clearSentMessages();
    const { token } = await nextUser();
    const product = await createProduct({ preorderEstimate: "Ships July 2027" });
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    const paymentId = `pay_cap_${Date.now()}`;
    const eventId = `evt-cap-${Date.now()}`;
    const payload = {
      payment: {
        entity: {
          id: paymentId,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "captured",
        },
      },
    };

    const wh1 = await postWebhook(eventId, "payment.captured", payload);
    assert.equal(wh1.status, 200);
    assert.equal(wh1.json.processed, true);

    const wh2 = await postWebhook(eventId, "payment.captured", payload);
    assert.equal(wh2.status, 200);
    assert.equal(wh2.json.duplicate, true);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.stock, 0);
    assert.equal(reloadedProd.reservedStock, 0);
    assert.equal(reloadedProd.preorderCount, 2);

    const reloadedOrder = await orderModel.findById(order._id).lean();
    assert.equal(reloadedOrder.orderStatus, "fulfilled");
    assert.equal(reloadedOrder.payment.status, "paid");
    assert.ok(reloadedOrder.stockConsumedAt);

    const adminEmails = getSentMessagesOfKind("admin-order");
    assert.equal(adminEmails.length, 1);
    assert.match(adminEmails[0].subject, /^\[PRE-BOOK\] /);
    assert.match(adminEmails[0].text, /Ships July 2027/);
    assert.match(adminEmails[0].html, /Ships July 2027/);
  });

  test("late capture on cancelled/expired pre-order sets needsRefund and NEVER re-takes a slot", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    await request(`/api/order/${order._id}/cancel`, { method: "POST", token });
    let reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 0);

    const wh = await postWebhook(`evt-late-${Date.now()}`, "payment.captured", {
      payment: {
        entity: {
          id: `pay_late_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "captured",
        },
      },
    });
    assert.equal(wh.status, 200);

    reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 0);

    const reloadedOrder = await orderModel.findById(order._id).lean();
    assert.equal(reloadedOrder.needsRefund, true);
    assert.equal(reloadedOrder.refundReason, "captured_after_cancellation");
  });

  test("pre-order whose product was restocked to active between order and capture still follows pre-order path", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    // Owner restocks product to active with 10 physical units while payment is in flight
    await productModel.updateOne(
      { _id: product._id },
      { $set: { status: "active", stock: 10, reservedStock: 0 } }
    );

    const wh = await postWebhook(`evt-restock-${Date.now()}`, "payment.captured", {
      payment: {
        entity: {
          id: `pay_restock_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "captured",
        },
      },
    });
    assert.equal(wh.status, 200);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.stock, 10);
    assert.equal(reloadedProd.reservedStock, 0);
    assert.equal(reloadedProd.preorderCount, 2);
  });

  test("paid pre-order + cancel does NOT release slot", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    await postWebhook(`evt-paid-c-${Date.now()}`, "payment.captured", {
      payment: {
        entity: {
          id: `pay_pc_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "captured",
        },
      },
    });

    const cancelRes = await request(`/api/order/${order._id}/cancel`, { method: "POST", token });
    assert.equal(cancelRes.status, 409);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 2);
  });

  test("paid pre-order + cron expiry does NOT release slot", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    await postWebhook(`evt-paid-cron-${Date.now()}`, "payment.captured", {
      payment: {
        entity: {
          id: `pay_pcron_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "captured",
        },
      },
    });

    await orderModel.updateOne(
      { _id: order._id },
      { $set: { stockReservedAt: new Date(Date.now() - config.STOCK_RESERVATION_TTL_MS - 60_000) } }
    );

    const released = await releaseStockNow();
    assert.equal(released, 0);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 2);
  });

  test("paid pre-order + late payment.failed webhook does NOT release slot", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order, razorpayOrderId } = await createPreorderAndRazorpayOrder(token, product, 2);

    await postWebhook(`evt-paid-pf-${Date.now()}`, "payment.captured", {
      payment: {
        entity: {
          id: `pay_ppf_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "captured",
        },
      },
    });

    const failWh = await postWebhook(`evt-late-pf-${Date.now()}`, "payment.failed", {
      payment: {
        entity: {
          id: `pay_lpf_${Date.now()}`,
          order_id: razorpayOrderId,
          amount: order.pricing.totalMinor,
          currency: "INR",
          status: "failed",
        },
      },
    });
    assert.equal(failWh.status, 200);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 2);
  });

  test("multi-instance: two concurrent releaseStockNow runs release expired pre-order slot once", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order } = await createPreorderAndRazorpayOrder(token, product, 2);

    await orderModel.updateOne(
      { _id: order._id },
      { $set: { stockReservedAt: new Date(Date.now() - config.STOCK_RESERVATION_TTL_MS - 60_000) } }
    );

    const [r1, r2] = await Promise.all([releaseStockNow(), releaseStockNow()]);
    assert.equal(r1 + r2, 1);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 0);
  });

  test("multi-instance: concurrent double cancel releases pre-order slot once", async () => {
    const { token } = await nextUser();
    const product = await createProduct();
    const { order } = await createPreorderAndRazorpayOrder(token, product, 2);

    const [c1, c2] = await Promise.all([
      request(`/api/order/${order._id}/cancel`, { method: "POST", token }),
      request(`/api/order/${order._id}/cancel`, { method: "POST", token }),
    ]);

    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);

    const reloadedProd = await productModel.findById(product._id).lean();
    assert.equal(reloadedProd.preorderCount, 0);
  });

  test("pre-order: cancel during fetchPayment flags needsRefund without re-taking slot, and webhook during verify keeps fulfilled", async () => {
    const productA = await createProduct({ preorderLimit: 5, preorderCount: 0 });
    const { token } = await nextUser();
    const { order: orderA, razorpayOrderId: rzpOrderA } = await createPreorderAndRazorpayOrder(token, productA, 2);
    const rzpPayA = `pay_pre_cancel_${Date.now()}`;

    fakeRazorpay.stagePayment(rzpPayA, {
      id: rzpPayA,
      order_id: rzpOrderA,
      amount: orderA.pricing.totalMinor,
      currency: "INR",
      status: "captured",
    });

    const origFetch = fakeRazorpay.payments.fetch;
    fakeRazorpay.payments.fetch = async (paymentId) => {
      const result = await origFetch(paymentId);
      const cancelRes = await request(`/api/order/${orderA._id}/cancel`, {
        method: "POST",
        token,
        body: {},
      });
      assert.equal(cancelRes.status, 200, cancelRes.text);
      return result;
    };

    try {
      const verifyRes = await request("/api/payments/razorpay/verify", {
        method: "POST",
        token,
        body: {
          orderId: String(orderA._id),
          razorpayPaymentId: rzpPayA,
          razorpayOrderId: rzpOrderA,
          razorpaySignature: crypto
            .createHmac("sha256", config.RAZORPAY_KEY_SECRET)
            .update(`${rzpOrderA}|${rzpPayA}`)
            .digest("hex"),
        },
      });
      assert.equal(verifyRes.status, 409, verifyRes.text);
      assert.equal(verifyRes.json.code, "ORDER_NOT_PAYABLE");
    } finally {
      fakeRazorpay.payments.fetch = origFetch;
    }

    const storedA = await orderModel.findById(orderA._id).lean();
    assert.equal(storedA.orderStatus, "cancelled");
    assert.equal(storedA.needsRefund, true);
    const reloadedA = await productModel.findById(productA._id).lean();
    assert.equal(reloadedA.preorderCount, 0);
    assert.equal(reloadedA.stock, 0);

    // Variant 2: webhook completing during fetchPayment keeps fulfilled and keeps slot without touching stock
    const productB = await createProduct({ preorderLimit: 5, preorderCount: 0 });
    const { order: orderB, razorpayOrderId: rzpOrderB } = await createPreorderAndRazorpayOrder(token, productB, 2);
    const rzpPayB = `pay_pre_wh_${Date.now()}`;

    fakeRazorpay.stagePayment(rzpPayB, {
      id: rzpPayB,
      order_id: rzpOrderB,
      amount: orderB.pricing.totalMinor,
      currency: "INR",
      status: "captured",
    });

    fakeRazorpay.payments.fetch = async (paymentId) => {
      const result = await origFetch(paymentId);
      const whRes = await postWebhook(
        `evt_pre_race_${Date.now()}`,
        "payment.captured",
        {
          payment: {
            entity: {
              id: rzpPayB,
              order_id: rzpOrderB,
              amount: orderB.pricing.totalMinor,
              currency: "INR",
              status: "captured",
            },
          },
        }
      );
      assert.equal(whRes.status, 200, whRes.text);
      return result;
    };

    try {
      const verifyB = await request("/api/payments/razorpay/verify", {
        method: "POST",
        token,
        body: {
          orderId: String(orderB._id),
          razorpayPaymentId: rzpPayB,
          razorpayOrderId: rzpOrderB,
          razorpaySignature: crypto
            .createHmac("sha256", config.RAZORPAY_KEY_SECRET)
            .update(`${rzpOrderB}|${rzpPayB}`)
            .digest("hex"),
        },
      });
      assert.equal(verifyB.status, 200, verifyB.text);
      assert.equal(verifyB.json.orderStatus, "fulfilled");
    } finally {
      fakeRazorpay.payments.fetch = origFetch;
    }

    const storedB = await orderModel.findById(orderB._id).lean();
    assert.equal(storedB.orderStatus, "fulfilled");
    assert.equal(storedB.payment.status, "paid");
    const reloadedB = await productModel.findById(productB._id).lean();
    assert.equal(reloadedB.preorderCount, 2);
    assert.equal(reloadedB.stock, 0);
  });
});
