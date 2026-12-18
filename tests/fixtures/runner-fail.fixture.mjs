import test from "node:test";
test("fixture: 一定失败", () => { throw new Error("intentional fixture failure"); });
