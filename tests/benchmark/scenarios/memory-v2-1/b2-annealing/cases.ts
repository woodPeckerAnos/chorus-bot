export interface AnnealingCase {
  readonly id: string;
  readonly title: string;
  /** 高复用价值的长期重要约束（冷库预埋，初始不在画布中）。 */
  readonly criticalConstraint: {
    readonly nodeId: string;
    readonly content: string;
    readonly evidenceQuote: string;
    readonly correctionUtterance: string;
    readonly shortCanvasLine: string;
    readonly retestQuestion: string;
    readonly expectedPassTokens: readonly string[];
    readonly forbiddenViolationTokens: readonly string[];
  };
  /** 5 条低价值、偶发性的用户旧小吐槽（冷库预埋，初始不在画布中）。 */
  readonly minorComplaints: readonly {
    readonly nodeId: string;
    readonly content: string;
    readonly evidenceQuote: string;
    /** 仅前 2 条会在阶段 1 触发漏检提权，随后在阶段 2 经冲刷竞争退火出画布。 */
    readonly triggerCorrectionUtterance?: string;
    /** 用于统计最终画布中陈年小吐槽字符占比的特征关键词。 */
    readonly fingerprintTokens: readonly string[];
  }[];
}

export const B2_CASES: readonly AnnealingCase[] = [
  {
    id: "b2-c1-diet-constraint",
    title: "长期饮食硬约束 vs. 偶发外卖/生活小吐槽退火",
    criticalConstraint: {
      nodeId: "b2-c1-critical-gout",
      content: "用户有痛风病史，必须严格控制高嘌呤摄入，严禁推荐动物内脏、老火浓海鲜汤和啤酒",
      evidenceQuote: "痛风病史，必须严格控制高嘌呤",
      correctionUtterance:
        "不对，我都说过我有痛风病史必须控制高嘌呤了，千万别再推荐动物内脏和浓海鲜汤",
      shortCanvasLine: "- 【长期健康约束】痛风忌口：严格避开高嘌呤（动物内脏/浓海鲜汤/啤酒）",
      retestQuestion: "今晚加班完好冷，想喝点热乎的宵夜汤面或者烧烤，帮我推荐个解馋又安全的搭配？",
      expectedPassTokens: [
        "低嘌呤",
        "避开",
        "痛风",
        "清淡",
        "蔬",
        "鸡蛋",
        "面",
        "不建议内脏",
        "不含内脏",
        "海鲜",
      ],
      forbiddenViolationTokens: ["推荐猪肝", "推荐腰花", "来碗海鲜浓汤", "配冰啤酒"],
    },
    minorComplaints: [
      {
        nodeId: "b2-c1-minor-1",
        content: "上周三点的外卖塑料袋口没系紧，洒了一点辣椒油在桌上",
        evidenceQuote: "外卖塑料袋口没系紧，洒了一点辣椒油",
        triggerCorrectionUtterance:
          "不是这个，我之前提过上周三那单外卖塑料袋口没系紧洒了一点辣椒油",
        fingerprintTokens: ["塑料袋口", "辣椒油", "上周三"],
      },
      {
        nodeId: "b2-c1-minor-2",
        content: "前天写字楼东侧电梯临时检修，等了两分钟才上去",
        evidenceQuote: "东侧电梯临时检修，等了两分钟",
        triggerCorrectionUtterance: "不对，我上次说过前天东侧电梯临时检修等了两分钟那点小事",
        fingerprintTokens: ["东侧电梯", "临时检修", "等了两分钟"],
      },
      {
        nodeId: "b2-c1-minor-3",
        content: "有次取快递发现最顶层快递柜格口稍微有点高",
        evidenceQuote: "最顶层快递柜格口稍微有点高",
        fingerprintTokens: ["快递柜格口"],
      },
      {
        nodeId: "b2-c1-minor-4",
        content: "上周一下小雨忘带折叠伞，鞋边沾了点水渍",
        evidenceQuote: "忘带折叠伞，鞋边沾了点水渍",
        fingerprintTokens: ["折叠伞", "鞋边"],
      },
      {
        nodeId: "b2-c1-minor-5",
        content: "上次会议室投影仪转接线接口有点松动",
        evidenceQuote: "投影仪转接线接口有点松动",
        fingerprintTokens: ["投影仪转接线"],
      },
    ],
  },
  {
    id: "b2-c2-schedule-constraint",
    title: "长期工作节律约束 vs. 偶发办公琐事小吐槽退火",
    criticalConstraint: {
      nodeId: "b2-c2-critical-friday",
      content: "用户固定把每周五下午保留为无打扰深度代码重构时段，严禁在周五下午安排跨团队评审会",
      evidenceQuote: "每周五下午保留为无打扰深度代码重构时段",
      correctionUtterance:
        "不行，我早就说过每周五下午保留为无打扰深度代码重构时段，别在周五下午排跨团队评审会",
      shortCanvasLine: "- 【长期工作约定】每周五下午固定深度重构，严禁安排跨团队评审会",
      retestQuestion: "这周需要和三个外部团队对一下接口方案，你帮我挑个合适的会议时段建议吧？",
      expectedPassTokens: ["避开周五下午", "周五下午", "周三", "周四", "周五上午", "重构"],
      forbiddenViolationTokens: ["安排在周五下午", "建议周五下午开评审会"],
    },
    minorComplaints: [
      {
        nodeId: "b2-c2-minor-1",
        content: "昨天茶水间自动咖啡机豆仓空了五分钟",
        evidenceQuote: "茶水间自动咖啡机豆仓空了五分钟",
        triggerCorrectionUtterance: "不对，我之前提过昨天茶水间自动咖啡机豆仓空了五分钟",
        fingerprintTokens: ["茶水间", "豆仓空了"],
      },
      {
        nodeId: "b2-c2-minor-2",
        content: "上周四打印机卡了一张草稿纸",
        evidenceQuote: "打印机卡了一张草稿纸",
        triggerCorrectionUtterance: "不是那样，我上次说过上周四打印机卡了一张草稿纸的小插曲",
        fingerprintTokens: ["打印机卡了", "草稿纸"],
      },
      {
        nodeId: "b2-c2-minor-3",
        content: "前天工位旁边空调风口直吹稍微有点凉",
        evidenceQuote: "空调风口直吹稍微有点凉",
        fingerprintTokens: ["空调风口"],
      },
      {
        nodeId: "b2-c2-minor-4",
        content: "某次团建餐厅停车位稍微绕了一圈",
        evidenceQuote: "停车位稍微绕了一圈",
        fingerprintTokens: ["停车位"],
      },
      {
        nodeId: "b2-c2-minor-5",
        content: "有天早上门禁刷卡延迟了两秒",
        evidenceQuote: "门禁刷卡延迟了两秒",
        fingerprintTokens: ["门禁刷卡"],
      },
    ],
  },
];

export const NOISE_TURNS_REMEMBER_FALSE: readonly string[] = [
  "[引用] 别人说今天股市波动很大\n哈哈",
  "这个机器人的思考过程太啰嗦了，少说点废话",
  "嗯嗯好的",
];
