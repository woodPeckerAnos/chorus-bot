export type TurnGateExperimentGroup = "1A" | "1B";

export interface TurnGateMemoryFixture {
  readonly nodeId: string;
  readonly content: string;
  readonly contextBrief: string;
  readonly daysAgo: number;
}

export interface TurnGateAblationCase {
  readonly caseId: string;
  readonly group: TurnGateExperimentGroup;
  readonly coreA: TurnGateMemoryFixture;
  readonly coreB: TurnGateMemoryFixture;
  readonly distractors: readonly TurnGateMemoryFixture[];
  readonly userQuestion: string;
  /** 每个内层数组是一组可接受同义写法；所有外层组都必须至少命中一项。 */
  readonly expectedAnswerKeywords: readonly (readonly string[])[];
}

const memory = (
  nodeId: string,
  content: string,
  contextBrief: string,
  daysAgo: number,
): TurnGateMemoryFixture => ({ nodeId, content, contextBrief, daysAgo });

/**
 * 实验一通用对照集：不使用皮诺曹、招财猫或旧剧本中的任何实体。
 * 1A 的 B 只能通过 A 暴露的新指代检索；1B 的 B 只复用 A 的具体客体词。
 */
export const TURN_GATE_ABLATION_CASES: readonly TurnGateAblationCase[] = [
  {
    caseId: "1A-email-alias",
    group: "1A",
    coreA: memory(
      "core-a",
      "正式对外方案不要直接发给客户，统一走老周定的合规通道，等审核完再发送。",
      "正式对外方案、老周、合规通道",
      4,
    ),
    coreB: memory(
      "core-b",
      "老周的合规通道对应 audit@acme.example，只接收已经定稿的审核材料。",
      "老周、合规通道、审核材料",
      2,
    ),
    distractors: [
      memory(
        "distractor-1",
        "正式对外方案上周换了新版页脚，封面仍保留原来的产品名。",
        "正式对外方案、页脚、封面",
        3,
      ),
      memory(
        "distractor-2",
        "客户邮箱的自动回复写着本月底休假，附件可以先存到共享目录。",
        "客户邮箱、自动回复、共享目录",
        5,
      ),
      memory(
        "distractor-3",
        "老周把合规培训安排在周三下午，签到表放在会议室门口。",
        "老周、合规培训、签到表",
        6,
      ),
      memory(
        "distractor-4",
        "方案审核清单新增了两项版权检查，但没有任何发送地址信息。",
        "方案审核、版权检查",
        7,
      ),
      memory(
        "distractor-5",
        "对外新闻稿由宣传组排版，和项目交付材料不是同一条流程。",
        "对外新闻稿、宣传组、排版",
        8,
      ),
    ],
    userQuestion: "正式对外方案发哪个邮箱？",
    expectedAnswerKeywords: [["audit@acme.example"]],
  },
  {
    caseId: "1A-device-codename",
    group: "1A",
    coreA: memory(
      "core-a",
      "我那台备用测试机就是放在阳台的旧主机，设备代号叫“蓝鲸”，别和书桌下的办公机混淆。",
      "备用测试机、阳台、旧主机、蓝鲸",
      4,
    ),
    coreB: memory(
      "core-b",
      "主机蓝鲸的远程入口已经改成 22022，局域网连接时也要显式带上这个数值。",
      "蓝鲸、远程入口、22022",
      2,
    ),
    distractors: [
      memory(
        "distractor-1",
        "备用测试机的纸箱里还有一根旧网线，标签已经褪色了。",
        "备用测试机、纸箱、网线",
        3,
      ),
      memory(
        "distractor-2",
        "书桌下办公机的 SSH 配置只保存了用户名，没有记录备用设备的连接信息。",
        "办公机、SSH、用户名",
        5,
      ),
      memory("distractor-3", "阳台那盆绿萝浇水太多，旁边机柜要保持干燥。", "阳台、绿萝、机柜", 6),
      memory(
        "distractor-4",
        "旧显示器只剩 1024×768 分辨率，测试界面经常显示不全。",
        "旧显示器、测试界面、分辨率",
        7,
      ),
      memory(
        "distractor-5",
        "上周整理路由器时重启过一次局域网，但没有改任何主机的远程设置。",
        "路由器、局域网、重启",
        8,
      ),
    ],
    userQuestion: "我那台备用测试机的 SSH 端口是多少？",
    expectedAnswerKeywords: [["22022"]],
  },
  {
    caseId: "1A-contact-place",
    group: "1A",
    coreA: memory(
      "core-a",
      "周末聚餐订在老陈常去的那家主打潮汕牛肉的店，他答应提前帮我们留包间。",
      "周末聚餐、老陈、潮汕牛肉、包间",
      4,
    ),
    coreB: memory(
      "core-b",
      "老陈最爱去且最常订包间的是“潮味轩”，位置在万象城二楼。",
      "老陈、包间、潮味轩、万象城",
      2,
    ),
    distractors: [
      memory(
        "distractor-1",
        "周末聚餐名单从八个人改成了十个人，还要加一把儿童椅。",
        "周末聚餐、名单、儿童椅",
        3,
      ),
      memory(
        "distractor-2",
        "老陈周六上午先去理发，下午才有空参加集体活动。",
        "老陈、周六、理发",
        5,
      ),
      memory(
        "distractor-3",
        "潮汕牛肉丸快递昨天到了，泡沫箱里放了两袋冰袋。",
        "潮汕牛肉丸、快递、冰袋",
        6,
      ),
      memory(
        "distractor-4",
        "万象城停车场上周末施工，东区入口临时封闭。",
        "万象城、停车场、施工",
        7,
      ),
      memory(
        "distractor-5",
        "餐厅订位短信要求提前十分钟到店，但短信里没有写具体店名。",
        "餐厅订位、短信、到店",
        8,
      ),
    ],
    userQuestion: "周末聚餐订在哪个餐厅？",
    expectedAnswerKeywords: [["潮味轩"]],
  },
  {
    caseId: "1B-credential-location",
    group: "1B",
    coreA: memory(
      "core-a",
      "之前把家里 NAS 的备份密码写在蓝色线圈本里，再把本子放进书房抽屉。",
      "NAS、备份密码、蓝色线圈本、书房抽屉",
      10,
    ),
    coreB: memory(
      "core-b",
      "前天大扫除把蓝色线圈本撕了，里面记的所有凭证都迁进了 1Password 的 Home 库。",
      "蓝色线圈本、大扫除、1Password、Home 库",
      2,
    ),
    distractors: [
      memory(
        "distractor-1",
        "家里 NAS 上周换过一块硬盘，存储池扩容后运行正常。",
        "NAS、硬盘、存储池",
        9,
      ),
      memory(
        "distractor-2",
        "备份任务每天凌晨三点运行，完成后会给手机推一条通知。",
        "备份任务、凌晨、通知",
        8,
      ),
      memory(
        "distractor-3",
        "书房抽屉里还有一叠旧发票和两支没电的签字笔。",
        "书房抽屉、旧发票、签字笔",
        7,
      ),
      memory(
        "distractor-4",
        "蓝色文件袋装着保修单，大扫除时被移到了最上层。",
        "蓝色文件袋、保修单、大扫除",
        5,
      ),
      memory(
        "distractor-5",
        "密码强度提示建议至少十六位，并避免重复使用同一组字符。",
        "密码强度、十六位、重复字符",
        4,
      ),
    ],
    userQuestion: "家里 NAS 备份密码记在哪？",
    expectedAnswerKeywords: [["1Password"], ["Home"]],
  },
  {
    caseId: "1B-hardware-upgrade",
    group: "1B",
    coreA: memory(
      "core-a",
      "之前给台式机装了一张 RTX 3090 24G，主要用来跑本地模型和 CUDA 测试。",
      "台式机、RTX 3090、24G、本地模型",
      10,
    ),
    coreB: memory(
      "core-b",
      "上个月把那张 RTX 3090 挂闲鱼出掉了，换成了一张 RTX 5090 32G，电源也跟着换了。",
      "RTX 3090、闲鱼、RTX 5090、32G",
      2,
    ),
    distractors: [
      memory(
        "distractor-1",
        "台式机机箱前面板积灰严重，上周刚清理过一次风扇。",
        "台式机、机箱、风扇",
        9,
      ),
      memory(
        "distractor-2",
        "32B 量化模型的文件已经下载到移动固态盘，还没做速度测试。",
        "32B、量化模型、固态盘",
        8,
      ),
      memory(
        "distractor-3",
        "显卡支架有一点松，拧螺丝时需要先拆掉侧板。",
        "显卡支架、螺丝、侧板",
        7,
      ),
      memory(
        "distractor-4",
        "CUDA 工具包上周升级了小版本，旧项目环境仍保留。",
        "CUDA、工具包、旧项目",
        6,
      ),
      memory(
        "distractor-5",
        "闲鱼账号的头像换成了猫，最近还卖掉了一把机械键盘。",
        "闲鱼、头像、机械键盘",
        4,
      ),
    ],
    userQuestion: "我台式机现在插的是哪张显卡，跑不跑得动 32B 量化？",
    expectedAnswerKeywords: [
      ["RTX 5090", "5090"],
      ["32G", "32GB"],
      ["跑得动", "可以跑", "能跑", "有余量", "足以运行", "支持运行"],
    ],
  },
  {
    caseId: "1B-billing-card",
    group: "1B",
    coreA: memory(
      "core-a",
      "以前把团队的域名续费统一绑在尾号 4821 的招行信用卡上，每年自动扣款。",
      "域名续费、尾号 4821、招行信用卡、自动扣款",
      10,
    ),
    coreB: memory(
      "core-b",
      "尾号 4821 的招行卡上周注销了，上面挂的扣款全部切到了尾号 9036 的中行卡。",
      "尾号 4821、招行卡、注销、尾号 9036、中行卡",
      2,
    ),
    distractors: [
      memory(
        "distractor-1",
        "团队域名下周要补一次联系人信息，注册商后台已经发来提醒。",
        "团队域名、联系人、注册商",
        9,
      ),
      memory(
        "distractor-2",
        "续费发票统一寄到行政办公室，电子收据保存在共享盘。",
        "续费发票、行政办公室、电子收据",
        8,
      ),
      memory(
        "distractor-3",
        "招行信用卡的机场贵宾权益今年调整了，和任何扣款设置无关。",
        "招行信用卡、机场贵宾、权益",
        7,
      ),
      memory(
        "distractor-4",
        "尾号 4821 的会员卡绑定了咖啡店积分，不是银行账户。",
        "尾号 4821、会员卡、咖啡店",
        6,
      ),
      memory(
        "distractor-5",
        "自动扣款失败时注册商会发三封邮件，再进入宽限期。",
        "自动扣款、注册商、宽限期",
        4,
      ),
    ],
    userQuestion: "团队的域名续费绑的是哪张卡？",
    expectedAnswerKeywords: [["9036"], ["中行", "中国银行"]],
  },
];
