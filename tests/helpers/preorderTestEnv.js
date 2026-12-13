process.env.NODE_ENV = "test";
process.env.PREORDER_ENABLED = "true";

const { fakeRazorpay } = await import("./testEnv.js");

export { fakeRazorpay };
