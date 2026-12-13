import { fakeRazorpay } from "./helpers/preorderTestEnv.js";

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import config from "../src/config/config.js";
import productModel from "../src/models/product.model.js";
import {
  holdOrderInventory,
  releaseOrderInventory,
  consumeOrderInventory,
  PreorderUnavailableError,
} from "../src/services/stock.service.js";

void fakeRazorpay;

const TEST_DB = "idiot-pedals-test";

const testMongoUri = (() => {
  const [base, query = ""] = config.MONGO_URI.split("?");
  const lastSlash = base.lastIndexOf("/");
  const withDb = base.slice(0, lastSlash + 1) + TEST_DB;
  return query ? `${withDb}?${query}` : withDb;
})();

let skuCounter = 0;

const createOosPreorderProduct = async (overrides = {}) => {
  skuCounter += 1;
  return productModel.create({
    name: `Preorder Stock Pedal ${skuCounter}`,
    slug: `preorder-stock-pedal-${skuCounter}-${Date.now()}`,
    sku: `PSTK-${Date.now()}-${skuCounter}`,
    description: "Stock helper test fixture.",
    price: 2500,
    currency: "INR",
    stock: 0,
    reservedStock: 0,
    status: "out_of_stock",
    allowPreorder: true,
    preorderLimit: null,
    preorderEstimate: "Ships in 2 weeks",
    ...overrides,
  });
};

before(async () => {
  await mongoose.connect(testMongoUri);
  await mongoose.connection.dropDatabase();
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe("Pre-booking Step 2: order-aware stock helpers", () => {
  test("pre-order hold, release, and consume leave stock and reservedStock untouched", async () => {
    const product = await createOosPreorderProduct({ preorderLimit: 5 });

    await holdOrderInventory({
      orderType: "preorder",
      items: [{ productId: product._id, quantity: 2 }],
    });

    let reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.stock, 0);
    assert.equal(reloaded.reservedStock, 0);
    assert.equal(reloaded.preorderCount, 2);

    await consumeOrderInventory({
      orderType: "preorder",
      items: [{ productId: product._id, quantity: 2 }],
    });

    reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.stock, 0);
    assert.equal(reloaded.reservedStock, 0);
    assert.equal(reloaded.preorderCount, 2);

    await releaseOrderInventory({
      orderType: "preorder",
      orderStatus: "pending",
      payment: { status: "pending" },
      stockConsumedAt: null,
      items: [{ productId: product._id, quantity: 2 }],
    });

    reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.stock, 0);
    assert.equal(reloaded.reservedStock, 0);
    assert.equal(reloaded.preorderCount, 0);
  });

  test("limit enforced under concurrency (limit 2, 5 concurrent holds -> exactly 2 succeed)", async () => {
    const product = await createOosPreorderProduct({ preorderLimit: 2 });

    const attempts = Array.from({ length: 5 }, () =>
      holdOrderInventory({
        orderType: "preorder",
        items: [{ productId: product._id, quantity: 1 }],
      })
    );

    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 2);
    assert.equal(rejected.length, 3);
    for (const r of rejected) {
      assert.equal(r.reason instanceof PreorderUnavailableError, true);
      assert.equal(r.reason.statusCode, 409);
    }

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.preorderCount, 2);
    assert.equal(reloaded.stock, 0);
    assert.equal(reloaded.reservedStock, 0);
  });

  test("double release clamps at 0 and never goes negative", async () => {
    const product = await createOosPreorderProduct({ preorderLimit: 5 });

    await holdOrderInventory({
      orderType: "preorder",
      items: [{ productId: product._id, quantity: 2 }],
    });

    const unpaidOrder = {
      orderType: "preorder",
      orderStatus: "pending",
      payment: { status: "pending" },
      stockConsumedAt: null,
      items: [{ productId: product._id, quantity: 2 }],
    };

    await releaseOrderInventory(unpaidOrder);
    await releaseOrderInventory(unpaidOrder);

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.preorderCount, 0);
  });

  test("release on a paid or consumed pre-order is a no-op", async () => {
    const product = await createOosPreorderProduct({ preorderLimit: 5 });

    await holdOrderInventory({
      orderType: "preorder",
      items: [{ productId: product._id, quantity: 2 }],
    });

    await releaseOrderInventory({
      orderType: "preorder",
      orderStatus: "fulfilled",
      payment: { status: "paid" },
      stockConsumedAt: new Date(),
      items: [{ productId: product._id, quantity: 2 }],
    });

    await releaseOrderInventory({
      orderType: "preorder",
      orderStatus: "confirmed",
      payment: { status: "paid" },
      stockConsumedAt: null,
      items: [{ productId: product._id, quantity: 2 }],
    });

    const reloaded = await productModel.findById(product._id).lean();
    assert.equal(reloaded.preorderCount, 2);
  });
});
