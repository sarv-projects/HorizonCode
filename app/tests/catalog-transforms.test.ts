import { afterEach, describe, expect, test } from "bun:test";
import {
  CatalogTransformPipeline,
  catalogTransforms,
  loadCatalog,
  registerCatalogTransform,
  type Catalog,
} from "../src/core/catalog/catalog";

function makeBaseCatalog(): Catalog {
  return {
    providers: {
      acme: {
        id: "acme",
        defaultModel: "acme-1",
        models: {
          "acme-1": {
            id: "acme-1",
            provider: "acme",
            limit: { context: 128_000 },
          },
        },
      },
    },
    rejected: [],
  };
}

describe("CatalogTransformPipeline", () => {
  afterEach(() => {
    catalogTransforms.clear();
  });

  test("replays transforms cleanly on register/dispose without mutating base catalog", () => {
    const pipeline = new CatalogTransformPipeline();
    const base = makeBaseCatalog();

    const dispose = pipeline.register("add-custom", (cat) => ({
      ...cat,
      providers: {
        ...cat.providers,
        custom: {
          id: "custom",
          defaultModel: "c-1",
          models: {
            "c-1": { id: "c-1", provider: "custom", limit: { context: 32_000 } },
          },
        },
      },
    }));

    const applied = pipeline.apply(base);
    expect(Object.keys(applied.providers).sort()).toEqual(["acme", "custom"]);
    expect(Object.keys(base.providers)).toEqual(["acme"]); // base untouched

    dispose();
    const afterDispose = pipeline.apply(base);
    expect(Object.keys(afterDispose.providers)).toEqual(["acme"]);
  });

  test("runs transforms in deterministic priority then insertion order", () => {
    const pipeline = new CatalogTransformPipeline();
    const order: string[] = [];

    pipeline.register(
      "late",
      (cat) => {
        order.push("late");
        return cat;
      },
      { priority: 200 },
    );
    pipeline.register(
      "early-a",
      (cat) => {
        order.push("early-a");
        return cat;
      },
      { priority: 10 },
    );
    pipeline.register(
      "early-b",
      (cat) => {
        order.push("early-b");
        return cat;
      },
      { priority: 10 },
    );

    expect(pipeline.listIds()).toEqual(["early-a", "early-b", "late"]);
    pipeline.apply(makeBaseCatalog());
    expect(order).toEqual(["early-a", "early-b", "late"]);
  });

  test("isolates failing transforms into catalog.rejected without aborting others", () => {
    const pipeline = new CatalogTransformPipeline();
    pipeline.register("boom", () => {
      throw new Error("plugin exploded");
    });
    pipeline.register("ok-tag", (cat) => ({
      ...cat,
      providers: {
        ...cat.providers,
        acme: { ...cat.providers.acme!, name: "Acme Transformed" },
      },
    }));

    const result = pipeline.apply(makeBaseCatalog());
    expect(result.providers.acme?.name).toBe("Acme Transformed");
    expect(result.rejected.some((r) => r.includes("transform:boom failed: plugin exploded"))).toBe(true);
  });

  test("global registerCatalogTransform integrates live with loadCatalog()", () => {
    const dispose = registerCatalogTransform("inject-local-test", (cat) => ({
      ...cat,
      providers: {
        ...cat.providers,
        "local-test-provider": {
          id: "local-test-provider",
          defaultModel: "lt-1",
          models: {
            "lt-1": { id: "lt-1", provider: "local-test-provider", limit: { context: 64_000 } },
          },
        },
      },
    }));
    try {
      const loaded = loadCatalog({});
      expect(loaded.providers["local-test-provider"]?.defaultModel).toBe("lt-1");
    } finally {
      dispose();
    }
    const reloaded = loadCatalog({});
    expect(reloaded.providers["local-test-provider"]).toBeUndefined();
  });
});
