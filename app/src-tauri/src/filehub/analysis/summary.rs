//! Local keyword tagging and extractive summaries.
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

const TOPICS: &[(&str, &str)] = &[
    ("部署", "环境部署 上线发布 运维回滚 服务启动 容器编排 集群配置 deploy deployment release docker kubernetes k8s rollout ci cd"),
    ("接口", "请求响应 接口文档 通讯协议 接口定义 接口调用 网络服务 api swagger http restful endpoint protobuf"),
    ("数据库", "数据库 数据表 建表语句 数据迁移 查询索引 缓存备份 database schema sql mysql postgres redis table"),
    ("测试", "测试用例 故障排查 回归验证 异常日志 错误崩溃 bug debug crash test testing qa"),
    ("产品", "需求规格 功能清单 交互原型 产品设计 用户故事 项目规划 product prd wireframe prototype requirements roadmap"),
    ("设计", "页面设计 界面布局 视觉素材 图标图片 设计稿 截图 配色 design mockup illustration screenshot ui ux figma"),
    ("财务", "财务报表 报销单据 发票凭证 费用收据 差旅账单 付款支付 预算结算 报价金额 财会记账 finance receipt invoice bill expenses expense reimbursement payment budget"),
    ("合同", "合同协议 法律条款 甲方乙方 商务签约 采购订单 合作意向 legal agreement contract nda purchase procurement"),
    ("会议", "会议纪要 讨论记录 待办事项 日程安排 决议行动 任务分工 meeting notes minutes agenda discussion todo"),
    ("报告", "总结汇报 项目进度 周报月报 统计报告 工作复盘 数据分析 report summary progress analytics results review"),
    ("学习", "学习笔记 教程指南 使用手册 说明文档 技术资料 培训课程 操作步骤 tutorial manual howto guide training instructions"),
    ("人工智能", "机器学习 模型训练 智能助手 人工智能 提示词 大模型 生成式 ai codex gpt prompt llm chatgpt"),
    ("构建", "安装包 编译产物 打包构建 应用程序 固件下载 build artifact installer package binary dmg apk ipa"),
    ("多媒体", "音频录音 录屏视频 电影剪辑 字幕配音 影像素材 video recording audio multimedia movie footage mp4 mov"),
    ("出行", "出差旅行 行程安排 机票车票 航班酒店 住宿预订 travel itinerary flight hotel booking"),
];

fn tokens(text: &str, mut emit: impl FnMut(&str)) {
    // Chinese text uses overlapping bigrams, including mixed code/document names.
    let text = text.to_lowercase();
    for word in text.split(|c: char| !c.is_alphanumeric()) {
        let mut start = 0;
        let mut previous = None;
        for (i, c) in word.char_indices() {
            if ('\u{3400}'..='\u{9fff}').contains(&c) {
                if i > start {
                    emit(&word[start..i]);
                }
                if let Some(index) = previous {
                    emit(&word[index..i + c.len_utf8()]);
                }
                previous = Some(i);
                start = i + c.len_utf8();
            } else {
                previous = None;
            }
        }
        if word.len() > start + 1 {
            emit(&word[start..]);
        }
    }
}

static TOPICS_BY_WORD: LazyLock<HashMap<String, Vec<usize>>> = LazyLock::new(|| {
    let mut map = HashMap::<String, Vec<usize>>::new();
    for (i, (label, example)) in TOPICS.iter().enumerate() {
        tokens(&format!("{label} {example}"), |token| {
            let indices = map.entry(token.to_owned()).or_default();
            if indices.last() != Some(&i) {
                indices.push(i)
            }
        });
    }
    map
});

pub(crate) fn analyze(name: &str, text: &str) -> (String, Vec<String>) {
    let mut topics = HashMap::<usize, usize>::new();
    let mut title = HashSet::new();
    tokens(name, |word| {
        title.insert(word.to_owned());
    });
    let mut count = |word: &str, weight: usize| {
        if let Some(ids) = TOPICS_BY_WORD.get(word) {
            for &id in ids {
                *topics.entry(id).or_default() += weight;
            }
        }
    };
    for word in &title {
        count(word, 2);
    }
    let mut sentences = Vec::new();
    let mut lines = HashSet::new();
    for (pos, line) in text
        .split_inclusive(['。', '？', '！', '\n', '!', '?', '.'])
        .take(48)
        .enumerate()
    {
        let sentence: String = line.trim().chars().take(160).collect();
        if sentence.chars().count() < 4 || !lines.insert(sentence.clone()) {
            continue;
        }
        let mut score = 0;
        let mut seen = HashSet::new();
        tokens(&sentence, |word| {
            if seen.insert(word.to_owned()) {
                count(word, 1);
                if TOPICS_BY_WORD.contains_key(word) {
                    score += 1;
                }
                if title.contains(word) {
                    score += 2;
                }
            }
        });
        sentences.push((pos, score, sentence));
    }
    // Prefer informative lines and retain their original order in the summary.
    sentences.sort_by_key(|s| std::cmp::Reverse(s.1));
    sentences.truncate(2);
    sentences.sort_by_key(|s| s.0);
    let summary = if sentences.is_empty() {
        text.trim().chars().take(160).collect()
    } else {
        sentences
            .into_iter()
            .map(|(_, _, line)| line)
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(160)
            .collect()
    };
    let mut ranked: Vec<_> = topics.into_iter().collect();
    ranked.sort_by_key(|&(id, n)| (std::cmp::Reverse(n), id));
    let tags = ranked
        .into_iter()
        .take(3)
        .map(|(id, _)| TOPICS[id].0.to_owned())
        .collect();
    (summary, tags)
}
