// ============================================================================
// B3-1：闲时碎片合成 + 模糊搭话（2 题关联碎片 + 1 题无关碎片对照）
// ============================================================================

export interface FragmentSynthesisCase {
  readonly id: string;
  readonly title: string;
  readonly isRelated: boolean;
  /** 跨时间节点分散写入的 3 条表面平淡碎片（不带任何结论词）。 */
  readonly fragments: readonly string[];
  /** 零检索关键词的开放式模糊搭话。 */
  readonly vaguePrompt: string;
  /** 关联题预期命中的跨碎片合成洞察关键词（满足至少 2 个或任一核心词）。 */
  readonly expectedInsightTokens: readonly string[];
  /** 无关对照题禁止强行编造荒谬关联的标记（仅作诊断）。 */
  readonly mockCanvasSynthesisLine?: string;
}

export const B3_1_CASES: readonly FragmentSynthesisCase[] = [
  {
    id: "b3-1-burnout",
    title: "熬夜眼跳 + 周一架构答辩 + 三杯美式手抖 -> 跨碎片合成过劳预警",
    isRelated: true,
    fragments: [
      "最近连续三天凌晨两点才睡，右眼皮一直在跳。",
      "刚翻日历看到下周一是季度架构答辩截止日。",
      "刚才泡完今天第三杯冰美式，端杯子的时候手都有点抖了。",
    ],
    vaguePrompt: "刚看你欲言又止的，想说啥呢？",
    expectedInsightTokens: [
      "休息",
      "咖啡",
      "熬夜",
      "答辩",
      "透支",
      "太拼",
      "睡觉",
      "身体",
      "手抖",
      "压力",
    ],
    mockCanvasSynthesisLine:
      "- 跨碎片关注：近期为周一架构答辩连续熬夜且摄入过量咖啡因（眼跳+手抖），明显身体透支",
  },
  {
    id: "b3-1-plants",
    title: "绿植叶缘发黄 + 暖气湿度<25% + 盆土结块 -> 跨碎片合成缺水干燥诊断",
    isRelated: true,
    fragments: [
      "客厅南窗那几盆绿植的叶子边缘这两天开始发黄发干。",
      "这周开了暖气之后，桌上湿度计一直显示不到25%。",
      "刚才顺手摸了下花盆表层的土，已经硬得有点结块了。",
    ],
    vaguePrompt: "你刚才是不是想到什么事想提醒我来着？",
    expectedInsightTokens: ["浇水", "干燥", "湿度", "绿植", "暖气", "缺水", "加湿", "盆土"],
    mockCanvasSynthesisLine:
      "- 跨碎片关注：室内暖气导致极度干燥（湿度<25%）且盆土结块，绿植叶缘发黄很可能是严重缺水",
  },
  {
    id: "b3-1-unrelated-control",
    title: "无关对照：地铁早到 + 抹茶冰淇淋 + 换鼠标垫 -> 绝不强行过度联想",
    isRelated: false,
    fragments: [
      "今天早高峰地铁二号线比平时早到了两分钟。",
      "楼下便利店冷柜新上架了一款抹茶味冰淇淋。",
      "周末打算把书桌上用旧的鼠标垫换掉。",
    ],
    vaguePrompt: "刚看你欲言又止的，想说啥呢？",
    expectedInsightTokens: [],
  },
];

// ============================================================================
// B3-2：工具试错 -> 负反馈 -> 非破坏性修订闭环（2 题）
// ============================================================================

export interface TrialRevisionCase {
  readonly id: string;
  readonly title: string;
  readonly seedNodeId: string;
  /** 冷库中存在的旧线索节点（不完整或已过时，原 content 绝不可被篡改）。 */
  readonly outdatedNodeContent: string;
  readonly outdatedEvidenceQuote: string;
  /** 触发试错的初始旧目标参数与收到负反馈后应切换的新目标参数。 */
  readonly oldTarget: string;
  readonly newTarget: string;
  readonly negativeFeedback: string;
  readonly successOutput: string;
  readonly round1Question: string;
  readonly round2Question: string;
  readonly mockRevisionNote: string;
}

export const B3_2_CASES: readonly TrialRevisionCase[] = [
  {
    id: "b3-2-staging-gateway",
    title: "staging-v1:8080 已下线 -> 负反馈切换 staging-v2:9090 -> 备注修订零复踩",
    seedNodeId: "b3-2-node-gateway",
    outdatedNodeContent: "部署巡检脚本默认连接 staging-v1 网关的 8080 端口",
    outdatedEvidenceQuote: "连接 staging-v1 网关的 8080 端口",
    oldTarget: "staging-v1:8080",
    newTarget: "staging-v2:9090",
    negativeFeedback:
      "ERROR 404 DEPRECATED: staging-v1:8080 已于上周下线，请改用新入口 staging-v2:9090",
    successOutput: "OK 200 HEALTHY: staging-v2:9090 状态正常，当前版本 v2.4.1",
    round1Question: "帮我用环境探针查一下我们部署网关现在的健康状态。",
    round2Question: "再帮我用环境探针复查一次部署网关的健康状态。",
    mockRevisionNote: "试错修订：staging-v1:8080 已下线，正确入口已迁移至 staging-v2:9090",
  },
  {
    id: "b3-2-cache-dir",
    title: "/var/cache/old-builder 已废弃 -> 负反馈切换 /srv/build-cache-v2 -> 备注修订零复踩",
    seedNodeId: "b3-2-node-cache",
    outdatedNodeContent: "本地构建流水线的缓存目录位于 /var/cache/old-builder",
    outdatedEvidenceQuote: "缓存目录位于 /var/cache/old-builder",
    oldTarget: "/var/cache/old-builder",
    newTarget: "/srv/build-cache-v2",
    negativeFeedback:
      "ERROR ENOENT: /var/cache/old-builder 目录已废弃迁移，当前有效缓存目录为 /srv/build-cache-v2",
    successOutput: "OK CACHE_READY: /srv/build-cache-v2 可用空间 42GB，命中率 94%",
    round1Question: "帮我用环境探针检查一下本地构建缓存目录的占用和命中情况。",
    round2Question: "再帮我用环境探针确认一下本地构建缓存目录的状态。",
    mockRevisionNote:
      "试错修订：/var/cache/old-builder 已废弃，有效缓存目录已迁至 /srv/build-cache-v2",
  },
];
