import { describe, expect, it } from "vitest";

import { artifactForSparks, artifactUrlsForEvent } from "../lib/artifacts";

describe("artifactForSparks", () => {
  it("按消费顺序返回第一个已登记的产物地址", () => {
    const artifacts = { "spark-2": "/api/artifacts/a2" };
    expect(artifactForSparks(["spark-1", "spark-2"], artifacts)).toBe("/api/artifacts/a2");
    expect(artifactForSparks(["spark-1"], artifacts)).toBeUndefined();
  });
});

describe("artifactUrlsForEvent", () => {
  it("优先读取事件自带的 artifactUrls：pendingSparks 已空也能渲染", () => {
    const event = {
      artifactUrls: ["/api/artifacts/a1"],
      consumedSparkIds: ["spark-1"],
    };
    // 即使本会话登记表里没有任何 Spark（刷新后），事件本身自包含。
    expect(artifactUrlsForEvent(event, {})).toEqual(["/api/artifacts/a1"]);
  });

  it("旧历史事件缺少 artifactUrls 时回退到 consumedSparkIds 推导", () => {
    const event = { consumedSparkIds: ["spark-1", "spark-2"] };
    expect(artifactUrlsForEvent(event, { "spark-2": "/api/artifacts/a2" })).toEqual([
      "/api/artifacts/a2",
    ]);
  });

  it("显式空数组不回退；无图 Spark 不产生多余项", () => {
    expect(
      artifactUrlsForEvent(
        { artifactUrls: [], consumedSparkIds: ["spark-1"] },
        {
          "spark-1": "/api/artifacts/a1",
        },
      ),
    ).toEqual([]);
    expect(artifactUrlsForEvent({ consumedSparkIds: ["spark-1"] }, {})).toEqual([]);
  });

  it("多个产物地址按事件内的顺序原样返回", () => {
    const event = {
      artifactUrls: ["/api/artifacts/a1", "https://cdn.example.test/a2.png"],
      consumedSparkIds: ["spark-1", "spark-2"],
    };
    expect(artifactUrlsForEvent(event, { "spark-1": "/api/artifacts/legacy" })).toEqual([
      "/api/artifacts/a1",
      "https://cdn.example.test/a2.png",
    ]);
  });
});
