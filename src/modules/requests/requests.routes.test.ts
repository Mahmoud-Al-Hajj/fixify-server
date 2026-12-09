import "../../lib/test-env";
import { test } from "node:test";
import assert from "node:assert/strict";
import { requestsRouter } from "./requests.routes";

// The first GET route of the router that matches a path, as Express tries
// them: in registration order. match() is on every router 2.x layer but not
// in its types.
function firstGetRoute(path: string): string | undefined {
  for (const layer of requestsRouter.stack) {
    const match: unknown = Reflect.get(layer, "match");
    if (
      layer.route &&
      layer.route.stack.some((handler) => handler.method === "get") &&
      typeof match === "function" &&
      match.call(layer, path) === true
    ) {
      return layer.route.path;
    }
  }
  return undefined;
}

test("GET /requests/return-match reaches its own route, not /:id", () => {
  assert.equal(firstGetRoute("/return-match"), "/return-match");
});

test("GET /requests/:id still reaches /:id", () => {
  assert.equal(firstGetRoute("/00000000-0000-4000-8000-000000000001"), "/:id");
});
