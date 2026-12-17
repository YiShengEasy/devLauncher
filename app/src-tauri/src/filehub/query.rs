//! Recognise explicit filters and a small set of natural date, source and
//! size phrases. Leave free text for the filename and full-text search.
use super::store::File;
use chrono::{Datelike, Days, Local, Months, NaiveDate, TimeZone};
use regex::{Captures, Regex};
use std::{path::Path, sync::LazyLock};

#[derive(Default, Debug)]
enum Clock {
    #[default]
    CreatedOrAdded,
    Created,
    Modified,
    Used,
    Added,
}

#[derive(Default, Debug)]
pub(super) struct Query {
    pub terms: Vec<String>,
    clock: Clock,
    days: Option<(NaiveDate, NaiveDate)>,
    unused_since: Option<NaiveDate>,
    sizes: Vec<(String, u64)>,
    source: Option<String>,
    project: Option<String>,
    kind: Option<String>,
    tags: Vec<String>,
    favorite: bool,
    temporary: bool,
}

pub(super) fn parse(input: &str) -> Query {
    parse_on(input, Local::now().date_naive())
}

fn date_range(s: &str, today: NaiveDate) -> Option<(NaiveDate, NaiveDate)> {
    let since = |days: u64| Some((today.checked_sub_days(Days::new(days))?, today));
    let period =
        |first: NaiveDate| Some((first, first.checked_add_months(Months::new(1))?.pred_opt()?));
    let month = today.with_day(1)?;
    match s {
        "今天" | "今日" => since(0),
        "昨天" | "昨日" => {
            let day = today.pred_opt()?;
            Some((day, day))
        }
        "前天" => {
            let day = today.checked_sub_days(Days::new(2))?;
            Some((day, day))
        }
        "本周" | "这周" => since(today.weekday().num_days_from_monday() as u64),
        "上周" => {
            let monday =
                today.checked_sub_days(Days::new(today.weekday().num_days_from_monday() as u64))?;
            Some((monday.checked_sub_days(Days::new(7))?, monday.pred_opt()?))
        }
        "本月" | "这个月" => period(month),
        "上月" | "上个月" => period(month.checked_sub_months(Months::new(1))?),
        "今年" => Some((today.with_ordinal(1)?, today)),
        "最近" | "最近一周" | "过去一周" | "近一周" => since(6),
        s if s.ends_with('天') => {
            let n = s
                .trim_matches(|c: char| !c.is_ascii_digit())
                .parse::<u64>()
                .ok()?;
            since(n.checked_sub(1)?)
        }
        s if s.ends_with('月') => {
            let (year, m) = s
                .trim_end_matches('月')
                .split_once('年')
                .map_or((None, s.trim_end_matches('月')), |(y, m)| (Some(y), m));
            let m = m.parse::<u32>().ok()?;
            let year = match year {
                Some(y) => y.parse().ok()?,
                None => today.year() - i32::from(m > today.month()),
            };
            period(NaiveDate::from_ymd_opt(year, m, 1)?)
        }
        s => {
            let day = NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()?;
            Some((day, day))
        }
    }
}

fn parse_on(input: &str, today: NaiveDate) -> Query {
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)(?:^|\s)(?:(项目|project|来源|source|类型|type|ext|标签|tag)[:：]|#)(?:"([^"]+)"|([^\s"]+))"#
        ).unwrap()
    });
    static SIZE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)(?:大小\s*[:：]?\s*)?(不小于|不大于|至少|至多|大于|超过|小于|低于|>=|<=|≥|≤|>|<)\s*(\d+(?:\.\d+)?)\s*([kmgt]i?b?|b|字节)"
        ).unwrap()
    });
    static DATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?:日期[:：])?(今天|今日|昨天|昨日|前天|本周|这周|上周|本月|这个月|上月|上个月|今年|(?:最近|过去|近)\s*(?:\d{1,4}\s*天|一周)|最近|(?:\d{4}年)?\d{1,2}月|\d{4}-\d{2}-\d{2})(?:的)?"
        ).unwrap()
    });
    static ACTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(没用过|未使用过?|没打开过|生成|创建|新增|收录|导入|修改|编辑|更新|使用|打开|访问|下载|收藏|暂存)(?:过)?(?:的)?(?:文件)?"
        ).unwrap()
    });
    let mut q = Query::default();
    let input = FIELD.replace_all(input, |c: &Captures| {
        let value = c
            .get(2)
            .or_else(|| c.get(3))
            .unwrap()
            .as_str()
            .to_lowercase();
        match c.get(1).map(|k| k.as_str().to_ascii_lowercase()).as_deref() {
            Some("project" | "项目") => q.project = Some(value),
            Some("source" | "来源") => q.source = Some(value),
            Some("type" | "类型" | "ext") => q.kind = Some(value),
            _ => q.tags.push(value),
        }
        " "
    });
    let input = SIZE.replace_all(&input, |c: &Captures| {
        let power = match c[3].to_ascii_lowercase().as_bytes()[0] {
            b'k' => 1,
            b'm' => 2,
            b'g' => 3,
            b't' => 4,
            _ => 0,
        };
        let size = c[2].parse::<f64>().unwrap_or_default() * 1024_f64.powi(power);
        q.sizes.push((c[1].to_string(), size.round() as u64));
        " "
    });
    let mut recent = false;
    let input = DATE.replace(&input, |c: &Captures| {
        if let Some(range) = date_range(&c[1].replace(' ', ""), today) {
            recent = &c[1] == "最近";
            q.days = Some(range);
            " ".to_owned()
        } else {
            c[0].to_owned()
        }
    });
    let input = ACTION.replace(&input, |c: &Captures| {
        // Preserve literal names like 使用手册 and 开发环境配置 when no
        // date or explicit "…的" action qualifier indicates a filter.
        if !c[0].contains('的')
            && !c[0].ends_with("文件")
            && (q.days.is_none() || c.get(0).unwrap().end() != input.len())
        {
            return c[0].to_string();
        }
        match &c[1] {
            "没用过" | "未使用" | "未使用过" | "没打开过" => {
                q.unused_since = match q.days {
                    Some((since, _)) if !recent => Some(since),
                    _ => today.checked_sub_days(Days::new(29)),
                };
                q.days = None;
            }
            "生成" | "创建" | "新增" => q.clock = Clock::Created,
            "导入" | "收录" => q.clock = Clock::Added,
            "编辑" | "修改" | "更新" => q.clock = Clock::Modified,
            "打开" | "访问" | "使用" => q.clock = Clock::Used,
            "下载" => q.source = Some("下载".into()),
            "收藏" => q.favorite = true,
            "暂存" => q.temporary = true,
            _ => {}
        }
        " ".to_owned()
    });
    for word in input.split_whitespace() {
        let token = word.to_lowercase();
        match token.trim_start_matches('.') {
            "文件" | "的"
                if q.days.is_some() || q.unused_since.is_some() || !q.sizes.is_empty() => {}
            "微信" | "wechat" | "codex" | "浏览器" | "截图" | "录屏" | "下载"
                if q.source.is_none() =>
            {
                q.source = Some(token)
            }
            "文档" | "表格" | "图片" | "视频" | "音频" | "压缩包" | "代码" | "pdf" | "excel"
            | "word" | "ppt" | "pptx" | "xlsx" | "xls" | "doc" | "docx" | "jpg" | "png" | "md"
            | "txt" | "zip" | "sql" | "json" | "mp4"
                if q.kind.is_none() =>
            {
                q.kind = Some(token)
            }
            _ => q.terms.push(word.to_string()),
        }
    }
    q
}

fn day(ms: i64) -> Option<NaiveDate> {
    if ms == 0 {
        return None;
    }
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|d| d.date_naive())
}

fn is_kind(file: &File, kind: &str) -> bool {
    let ext = Path::new(&file.name)
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    file.kind == kind
        || match kind.trim_start_matches('.') {
            "excel" => matches!(ext.as_str(), "xlsx" | "xls" | "xlsm" | "csv"),
            "word" => matches!(ext.as_str(), "doc" | "docx"),
            "ppt" => matches!(ext.as_str(), "ppt" | "pptx"),
            "jpg" => matches!(ext.as_str(), "jpg" | "jpeg"),
            ext_filter => ext == ext_filter,
        }
}

impl Query {
    pub fn prefer_usage_time(&mut self) {
        if matches!(self.clock, Clock::CreatedOrAdded) {
            self.clock = Clock::Used;
        }
    }

    pub fn matches(&self, f: &File) -> bool {
        if self.favorite && !f.favorite || self.temporary && !f.temporary {
            return false;
        }
        if let Some((start, end)) = self.days {
            let within = |ms| day(ms).is_some_and(|date| (start..=end).contains(&date));
            let hit = match self.clock {
                Clock::CreatedOrAdded => within(f.created) || within(f.added),
                Clock::Created => within(f.created),
                Clock::Added => within(f.added),
                Clock::Modified => within(f.modified),
                Clock::Used => within(f.used),
            };
            if !hit {
                return false;
            }
        }
        if self
            .unused_since
            .is_some_and(|since| day(f.used).is_some_and(|d| d >= since))
        {
            return false;
        }
        if self.kind.as_ref().is_some_and(|k| !is_kind(f, k)) {
            return false;
        }
        if let Some(source) = self.source.as_deref() {
            let origin = f.source.to_lowercase();
            let hit = match source {
                "微信" | "wechat" => origin.contains("微信") || origin.contains("wechat"),
                "截图" | "录屏" => origin.contains(source) || f.name.contains(source),
                _ => origin.contains(source),
            };
            if !hit {
                return false;
            }
        }
        if self.project.as_ref().is_some_and(|name| {
            f.project.to_lowercase() != *name
                && !f.related_projects.iter().any(|p| p.to_lowercase() == *name)
        }) {
            return false;
        }
        if !self
            .tags
            .iter()
            .all(|t| f.tags.iter().any(|tag| tag.to_lowercase() == *t))
        {
            return false;
        }
        self.sizes.iter().all(|(op, n)| match op.as_str() {
            "不小于" | "至少" | ">=" | "≥" => f.size >= *n,
            "不大于" | "至多" | "<=" | "≤" => f.size <= *n,
            "大于" | "超过" | ">" => f.size > *n,
            _ => f.size < *n,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn on(s: &str) -> Query {
        parse_on(s, NaiveDate::from_ymd_opt(2026, 1, 5).unwrap())
    }
    fn when(y: i32, m: u32, d: u32) -> i64 {
        Local
            .with_ymd_and_hms(y, m, d, 12, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    }
    #[test]
    fn calendar_windows_use_local_dates_even_across_years() {
        let mut f = File {
            name: "Example.PDF".into(),
            created: when(2025, 12, 31),
            added: when(2026, 1, 4),
            ..File::default()
        };
        let q = on("昨天的 PDF");
        assert!(q.terms.is_empty() && q.matches(&f));
        assert!(!on("昨天生成的 PDF").matches(&f));
        assert!(on("最近生成的文件").matches(&f));
        f.name = "账单.xlsx".into();
        assert!(!q.matches(&f));
        assert!(on("上周的 Excel").matches(&f));
        f.source = "截图".into();
        assert!(on("12月 截图").matches(&f));
        assert!(!on("2024年12月 截图").matches(&f));
        assert!(!on("今天收录的文件").matches(&f));
        assert!(on("最近没用过的文件").matches(&f));
        f.used = when(2026, 1, 2);
        assert!(!on("最近没用过的文件").matches(&f));
        assert!(on("近 2 天没用过的文件").matches(&f));
        assert!(on("过去 4 天打开的文件").matches(&f));
    }
    #[test]
    fn keeps_free_terms_for_full_text_and_combines_structured_filters() {
        let mut f = File {
            source: "Codex".into(),
            project: "SL".into(),
            tags: vec!["部署".into(), "生产环境".into()],
            size: 100 * 1024 * 1024,
            ..File::default()
        };
        assert_eq!(parse("SL 接口文档").terms, ["SL", "接口文档"]);
        assert_eq!(parse("上周的 使用手册").terms, ["使用手册"]);
        let q = parse("Codex 生成的报告");
        assert_eq!(q.terms, ["报告"]);
        assert!(q.matches(&f));
        let wechat = parse("微信 合同");
        assert!(!wechat.matches(&f));
        f.source = "微信接收".into();
        assert!(wechat.matches(&f));
        assert_eq!(wechat.terms, ["合同"]);
        assert!(!parse("大于100MB").matches(&f));
        let q = parse("project:sl #部署 #生产环境 >=100 MB <0.5GiB");
        assert!(q.terms.is_empty() && q.matches(&f));
        f.tags.pop();
        assert!(!q.matches(&f));
        assert!(!parse("项目：other").matches(&f));
        assert!(parse("未分类 文档名").matches(&f));
    }
}
