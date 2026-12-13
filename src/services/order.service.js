import crypto from "crypto";
import mongoose from "mongoose";

import config from "../config/config.js";
import Product from "../models/product.model.js";
import Order from "../models/order.model.js";
import {
    sendAdminOrderEmail,
} from './order.email.service.js'

import { multiplyMinor, toMajor, toMinor } from "../utils/money.js";
import {
    holdOrderInventory,
    releaseOrderInventory,
} from "./stock.service.js";

/** Mirrors the order line quantity bounds enforced by the schema. */
const MAX_ITEM_QUANTITY = 100;
const PREORDER_MAX_QTY_PER_LINE = 5;

const generateOrderNumber = () => {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();

  return `IP-${timestamp}-${random}`;
};

const createOrder = async ({
  userId,
  items,
  paymentMethod,
  customer,
  shippingAddress,
  acknowledgePreorder = false,
}) => {
  // --------------------------------------------------
  // 1. Merge duplicate productId lines & load products
  // --------------------------------------------------

  const mergedByProductId = new Map();
  for (const requestedItem of items) {
    const key = requestedItem.productId.toString();
    const qty = requestedItem.quantity;

    if (
      !Number.isSafeInteger(qty) ||
      qty < 1 ||
      qty > MAX_ITEM_QUANTITY
    ) {
      const error = new Error(
        `Quantity must be a whole number between 1 and ${MAX_ITEM_QUANTITY}.`
      );
      error.statusCode = 400;
      error.code = "INVALID_QUANTITY";
      throw error;
    }

    const existing = mergedByProductId.get(key);
    if (existing) {
      existing.quantity += qty;
    } else {
      mergedByProductId.set(key, {
        productId: requestedItem.productId,
        quantity: qty,
      });
    }
  }

  const normalizedItems = Array.from(mergedByProductId.values());
  const productIds = normalizedItems.map((item) => item.productId);

  const products = await Product.find({
    _id: { $in: productIds },
  }).lean();

  const productMap = new Map(
    products.map((product) => [
      product._id.toString(),
      product,
    ])
  );

  const orderItems = [];

  let subtotalMinor = 0;
  let hasStandard = false;
  let hasPreorder = false;
  const preorderItemsInfo = [];

  // --------------------------------------------------
  // 2. Build authoritative line items
  // --------------------------------------------------
  //
  // Every amount here is derived from the database price in integer paise.
  // Any price the client may have sent is never read — it is not part of the
  // line-item contract at all.

  for (const requestedItem of normalizedItems) {
    const product = productMap.get(
      requestedItem.productId.toString()
    );

    if (!product) {
      const error = new Error(
        "One or more requested products were not found."
      );

      error.statusCode = 404;

      throw error;
    }

    const quantity = requestedItem.quantity;

    /*
     * Defence in depth: the validator and the schema both enforce this, but a
     * non-integer quantity here would corrupt the paise arithmetic.
     */
    if (
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_ITEM_QUANTITY
    ) {
      const error = new Error(
        `Quantity for "${product.name}" must be a whole number between 1 and ${MAX_ITEM_QUANTITY}.`
      );

      error.statusCode = 400;
      error.code = "INVALID_QUANTITY";

      throw error;
    }

    const isPreorderEligible =
      config.PREORDER_ENABLED &&
      product.status === "out_of_stock" &&
      product.allowPreorder === true;

    if (isPreorderEligible) {
      if (quantity > PREORDER_MAX_QTY_PER_LINE) {
        const error = new Error(
          `Pre-order quantity for "${product.name}" cannot exceed ${PREORDER_MAX_QTY_PER_LINE}.`
        );
        error.statusCode = 400;
        error.code = "PREORDER_QTY_EXCEEDED";
        throw error;
      }

      const currentPreorderCount = product.preorderCount ?? 0;
      if (
        product.preorderLimit !== null &&
        product.preorderLimit !== undefined &&
        currentPreorderCount + quantity > product.preorderLimit
      ) {
        const error = new Error(
          `Product "${product.name}" has reached its pre-order limit.`
        );
        error.statusCode = 409;
        error.code = "PREORDER_UNAVAILABLE";
        throw error;
      }

      hasPreorder = true;
      const estimate =
        typeof product.preorderEstimate === "string"
          ? product.preorderEstimate.trim()
          : "";
      preorderItemsInfo.push({
        productId: String(product._id),
        name: product.name,
        estimate,
      });
    } else {
      if (product.status !== "active") {
        const error = new Error(
          `Product "${product.name}" is not available for purchase.`
        );

        error.statusCode = 409;

        throw error;
      }
      hasStandard = true;
    }

    const unitPriceMinor = toMinor(product.price);
    const itemTotalMinor = multiplyMinor(unitPriceMinor, quantity);

    subtotalMinor += itemTotalMinor;

    orderItems.push({
      productId: product._id,
      name: product.name,
      sku: product.sku,
      quantity,
      unitPrice: {
        amount: toMajor(unitPriceMinor),
        amountMinor: unitPriceMinor,
        currency: product.currency,
      },
      total: {
        amount: toMajor(itemTotalMinor),
        amountMinor: itemTotalMinor,
        currency: product.currency,
      },
      ...(isPreorderEligible &&
      typeof product.preorderEstimate === "string" &&
      product.preorderEstimate.trim()
        ? { preorderEstimate: product.preorderEstimate.trim() }
        : {}),
    });
  }

  if (hasStandard && hasPreorder) {
    const error = new Error(
      "Standard in-stock items and pre-order items cannot be mixed in the same order."
    );
    error.statusCode = 409;
    error.code = "MIXED_CART_NOT_ALLOWED";
    throw error;
  }

  const orderType = hasPreorder ? "preorder" : "standard";

  if (orderType === "preorder") {
    if (paymentMethod !== "razorpay") {
      const error = new Error(
        "Pre-orders require full upfront payment via Razorpay."
      );
      error.statusCode = 400;
      error.code = "PREORDER_REQUIRES_PREPAYMENT";
      throw error;
    }

    if (acknowledgePreorder !== true) {
      const summary = preorderItemsInfo
        .map((entry) =>
          entry.estimate ? `${entry.name} (${entry.estimate})` : entry.name
        )
        .join(", ");
      const error = new Error(
        `Pre-order acknowledgement is required for: ${summary}.`
      );
      error.statusCode = 409;
      error.code = "PREORDER_ACK_REQUIRED";
      error.products = preorderItemsInfo;
      throw error;
    }
  }

  const preorderEstimateSnapshot =
    orderType === "preorder"
      ? [
          ...new Set(
            preorderItemsInfo
              .map((entry) => entry.estimate)
              .filter(Boolean)
          ),
        ].join(" | ")
      : "";

  // --------------------------------------------------
  // 3. Calculate order-level pricing (integer paise)
  // --------------------------------------------------

  const shippingMinor = 0;
  const discountMinor = 0;

  const totalMinor = subtotalMinor + shippingMinor - discountMinor;

  // --------------------------------------------------
  // --------------------------------------------------
  // 3b. Reuse or supersede an open pending order
  // --------------------------------------------------
  //
  // A checkout submitted twice (a double tap, or a retry after a cancelled or
  // abandoned payment) must not create a second pending order and a second stock
  // reservation. COD is excluded: its `pending` means awaiting confirmation,
  // not awaiting payment, and a customer may legitimately place several.
  if (paymentMethod !== "cod") {
    const openOrders = await Order.find({
      userId,
      "payment.method": { $ne: "cod" },
      orderStatus: "pending",
      "payment.status": "pending",
      stockReservedAt: { $ne: null },
      stockReleasedAt: null,
    })
      .select("_id orderNumber orderType items shippingAddress stockReservedAt preorder")
      .lean();

    const sameItems = (existing, wanted) =>
      existing.length === wanted.length &&
      wanted.every((line) =>
        existing.some(
          (other) =>
            other.productId?.toString() === line.productId?.toString() &&
            other.quantity === line.quantity
        )
      );

    const sameAddress = (existing, wanted) =>
      (existing?.addressLine1 ?? "") === (wanted?.addressLine1 ?? "") &&
      (existing?.addressLine2 ?? "") === (wanted?.addressLine2 ?? "") &&
      (existing?.city ?? "") === (wanted?.city ?? "") &&
      (existing?.state ?? "") === (wanted?.state ?? "") &&
      (existing?.postalCode ?? "") === (wanted?.postalCode ?? "") &&
      (existing?.country ?? "") === (wanted?.country ?? "");

    const wantedItems = orderItems.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
    }));

    for (const open of openOrders) {
      const openOrderType = open.orderType ?? "standard";
      if (
        openOrderType === orderType &&
        sameItems(open.items ?? [], wantedItems) &&
        sameAddress(open.shippingAddress, shippingAddress)
      ) {
        // Identical checkout: hand back the order that already holds the stock/slot.
        return { ...open, reused: true };
      }
    }

    for (const open of openOrders) {
      /*
       * Claim before releasing. The conditional update is what makes this
       * race-safe: of two concurrent checkouts only one matches, so a
       * reservation cannot be released twice, and an order that has meanwhile
       * been paid or already released is left alone.
       */
      const claimed = await Order.findOneAndUpdate(
        { _id: open._id, orderStatus: "pending", stockReleasedAt: null },
        {
          $set: {
            orderStatus: "cancelled",
            stockReleasedAt: new Date(),
            "payment.status": "failed",
            "payment.failureReason": "order_superseded",
          },
        },
        { returnDocument: "after" }
      );

      if (!claimed) continue;

      await releaseOrderInventory(claimed);
    }
  }

  // 4. Reserve inventory atomically
  // --------------------------------------------------
  //
  // The conditional findOneAndUpdate inside reserveOrderStock is what makes
  // concurrent orders for the last unit safe: exactly one caller matches the
  // availability filter. If any line fails, whatever was already reserved in
  // this call is released before the error propagates.

  const reserved = await holdOrderInventory({
    orderType,
    items: orderItems.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
    })),
  });

  // --------------------------------------------------
  // 5. Persist the order
  // --------------------------------------------------

  let order;

  try {
    order = await Order.create({
      orderNumber: generateOrderNumber(),

      userId,

      orderType,

      ...(orderType === "preorder"
        ? { preorder: { estimate: preorderEstimateSnapshot } }
        : {}),

      items: orderItems,

      pricing: {
        subtotal: toMajor(subtotalMinor),
        shipping: toMajor(shippingMinor),
        discount: toMajor(discountMinor),
        total: toMajor(totalMinor),
        currency: "INR",
        subtotalMinor,
        shippingMinor,
        discountMinor,
        totalMinor,
      },

      customer,

      shippingAddress,

      payment: {
        method: paymentMethod,
        status: "pending",
      },

      orderStatus: "pending",

      stockReservedAt: new Date(),
    });
  } catch (error) {
    /*
     * The order did not persist, so the reservation/hold must not be held.
     */
    await releaseOrderInventory({ orderType, items: reserved });

    throw error;
  }

  // --------------------------------------------------
  // 6. Notify admin
  // --------------------------------------------------
  //
  // Email failure must NEVER cause the order itself
  // to fail because the order has already been persisted.
  //

  if(order.payment.method === "cod"){
    void sendAdminOrderEmail(order)
  }


  return order;
};

const getUserOrders = async ({
    userId,
    page = 1,
    limit = 10,
    status,
}) => {
    const filter = {
        userId,
    };

    if (status) {
        filter.orderStatus = status;
    }

    const skip = (page - 1) * limit;

    const [orders, total] = await Promise.all([
        Order.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),

        Order.countDocuments(filter),
    ]);

    return {
        orders,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
            hasNextPage: page * limit < total,
            hasPreviousPage: page > 1,
        },
    };
};

/**
 * Fetches a single order that belongs to `userId`.
 *
 * Accepts the Mongo ObjectId or the human-readable order number, so the UI can
 * link with whichever identifier it holds. Ownership is part of the query, so a
 * valid identifier belonging to somebody else returns null — the caller answers
 * 404, never 403 (no existence oracle).
 */
const getUserOrderById = async ({ userId, orderId }) => {
  const isObjectId = mongoose.isValidObjectId(orderId);

  return Order.findOne({
    ...(isObjectId ? { _id: orderId } : { orderNumber: orderId }),
    userId,
  }).lean();
};
/**
 * Cancels a pending order that belongs to `userId` and releases its stock
 * reservation. Idempotent: an order already cancelled returns it unchanged
 * rather than erroring. An order that is no longer cancellable (paid,
 * fulfilled, etc.) is a 409, not a silent no-op. A missing or foreign order
 * returns null — same no-existence-oracle rule as getUserOrderById.
 */
const cancelOrder = async ({ userId, orderId }) => {
  const isObjectId = mongoose.isValidObjectId(orderId);
  const identifierFilter = isObjectId ? { _id: orderId } : { orderNumber: orderId };

  const existing = await Order.findOne({
    ...identifierFilter,
    userId,
  }).lean();

  if (!existing) {
    return null; // controller answers 404
  }

  if (existing.orderStatus === "cancelled") {
    return { order: existing, alreadyCancelled: true };
  }

  if (existing.orderStatus !== "pending" || existing.payment?.status !== "pending") {
    const error = new Error("This order can no longer be cancelled.");
    error.statusCode = 409;
    error.code = "ORDER_NOT_CANCELLABLE";
    throw error;
  }

  /*
   * Claim before releasing, same pattern as the supersede claim in
   * createOrder: the conditional update is what makes this race-safe against
   * a concurrent webhook/payment confirming the order at the same instant.
   */
  const claimed = await Order.findOneAndUpdate(
    {
      ...identifierFilter,
      userId,
      orderStatus: "pending",
      "payment.status": "pending",
      stockReleasedAt: null,
    },
    {
      $set: {
        orderStatus: "cancelled",
        stockReleasedAt: new Date(),
        "payment.status": "failed",
        "payment.failureReason": "order_cancelled",
      },
    },
    { returnDocument: "after" }
  ).lean();

  if (!claimed) {
    // Lost the race — re-read and answer based on what actually happened,
    // rather than assuming our own request caused the mismatch.
    const now = await Order.findOne({ ...identifierFilter, userId }).lean();

    if (now?.orderStatus === "cancelled") {
      return { order: now, alreadyCancelled: true };
    }

    const error = new Error("This order can no longer be cancelled.");
    error.statusCode = 409;
    error.code = "ORDER_NOT_CANCELLABLE";
    throw error;
  }

  await releaseOrderInventory(claimed);

  return { order: claimed, alreadyCancelled: false };
};

export {
  createOrder,
  getUserOrders,
  getUserOrderById,
  cancelOrder,
};
