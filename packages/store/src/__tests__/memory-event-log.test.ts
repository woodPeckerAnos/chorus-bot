import { describe, expect, it } from "vitest";

import { MemoryEventLog } from "../memory-event-log.js";
import { botSpoke, proactiveTrigger, userSpoke } from "./fixtures.js";

describe("MemoryEventLog", () => {
  it("assigns global seqIds and replays one session after an exclusive checkpoint", async () => {
    const log = new MemoryEventLog();
    const first = userSpoke("session-1", "turn-1", "first");
    const suppliedSeqEvent = { ...first, seqId: 999 };

    await expect(log.append(suppliedSeqEvent)).resolves.toBe(1);
    await expect(log.append(userSpoke("session-2", "turn-1", "other"))).resolves.toBe(2);
    await expect(log.append(botSpoke("session-1", "turn-1", "answer"))).resolves.toBe(3);
    await expect(log.append(proactiveTrigger("session-1"))).resolves.toBe(4);

    const all = await log.replay("session-1");
    expect(all.map((event) => event.seqId)).toEqual([1, 3, 4]);
    expect(all[0]).toMatchObject({ text: "first", seqId: 1 });

    const resumed = await log.replay("session-1", 3);
    expect(resumed.map((event) => event.seqId)).toEqual([4]);
    expect(await log.replay("missing")).toEqual([]);
  });

  it("returns deep copies so callers cannot rewrite replay history", async () => {
    const log = new MemoryEventLog();
    const original = userSpoke("session-1", "turn-1", "original");
    await log.append(original);
    original.text = "external input mutation";

    const replayed = await log.replay("session-1");
    if (replayed[0]?.type !== "USER_SPOKE") {
      throw new Error("Expected USER_SPOKE");
    }
    replayed[0].text = "external replay mutation";

    expect(await log.listRecentTurns("session-1", 1)).toEqual([{ role: "user", text: "original" }]);
  });

  it("restores recent complete turns and the latest pending user in time order", async () => {
    const log = new MemoryEventLog();
    await log.append(userSpoke("session-1", "turn-1", "first question"));
    await log.append(botSpoke("session-1", "turn-1", "first answer"));
    await log.append(userSpoke("session-1", "turn-2", "ignored question"));
    await log.append(botSpoke("session-1", "turn-2", ""));
    await log.append(userSpoke("session-1", "turn-3", "latest question"));
    await log.append(proactiveTrigger("session-1"));
    await log.append(botSpoke("session-1", "turn-3", "latest answer"));
    await log.append(userSpoke("session-1", "turn-4", "stale pending"));
    await log.append(userSpoke("session-1", "turn-4", "current pending"));

    expect(await log.listRecentTurns("session-1", 1)).toEqual([
      { role: "user", text: "latest question" },
      { role: "assistant", text: "latest answer" },
      { role: "user", text: "current pending" },
    ]);
    expect(await log.listRecentTurns("session-1", 2)).toEqual([
      { role: "user", text: "first question" },
      { role: "assistant", text: "first answer" },
      { role: "user", text: "latest question" },
      { role: "assistant", text: "latest answer" },
      { role: "user", text: "current pending" },
    ]);
    expect(await log.listRecentTurns("session-1", 0)).toEqual([]);
  });

  it("按 turnId 配对新旧回答，迟到/乱序 BOT_SPOKE 不消费其它用户输入，ACK 不进历史", async () => {
    const log = new MemoryEventLog();
    await log.append(userSpoke("session-1", "turn-old", "旧问题"));
    await log.append(userSpoke("session-1", "turn-new", "新问题"));
    await log.append(botSpoke("session-1", "turn-new", "新回答"));
    await log.append(botSpoke("session-1", "turn-old", "旧回答一"));
    await log.append(botSpoke("session-1", "turn-old", "旧回答二"));
    await log.append(userSpoke("session-1", "turn-pending", "仍未回答"));
    await log.append({
      ...botSpoke("session-1", "turn-pending", "只是过渡"),
      speechKind: "ack",
    });

    expect(await log.listRecentTurns("session-1", 3)).toEqual([
      { role: "user", text: "旧问题" },
      { role: "assistant", text: "旧回答一\n旧回答二" },
      { role: "user", text: "新问题" },
      { role: "assistant", text: "新回答" },
      { role: "user", text: "仍未回答" },
    ]);
  });
});
