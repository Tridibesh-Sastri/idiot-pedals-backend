process.env.PREORDER_ENABLED = "true";

const { fakeRazorpay } = await import("./testEnv.js");

export { fakeRazorpay };
