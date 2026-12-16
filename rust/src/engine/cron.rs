use chrono::{DateTime, Datelike, Local, Timelike, Utc, Weekday};
use chrono_tz::Tz;
use std::collections::HashSet;

fn expand_cron_shorthand(expr: &str) -> Option<&'static str> {
    match expr.to_ascii_lowercase().as_str() {
        "@yearly" | "@annually" => Some("0 0 1 1 *"),
        "@monthly" => Some("0 0 1 * *"),
        "@weekly" => Some("0 0 * * 0"),
        "@daily" | "@midnight" => Some("0 0 * * *"),
        "@hourly" => Some("0 * * * *"),
        _ => None,
    }
}

fn month_alias(tok: &str) -> Option<u32> {
    match tok {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn dow_alias(tok: &str) -> Option<u32> {
    match tok {
        "sun" => Some(0),
        "mon" => Some(1),
        "tue" => Some(2),
        "wed" => Some(3),
        "thu" => Some(4),
        "fri" => Some(5),
        "sat" => Some(6),
        _ => None,
    }
}

fn parse_cron_atom(atom: &str, is_month: bool, is_dow: bool) -> Option<u32> {
    let lower = atom.trim().to_ascii_lowercase();
    if is_month {
        if let Some(m) = month_alias(&lower) {
            return Some(m);
        }
    }
    if is_dow {
        if let Some(d) = dow_alias(&lower) {
            return Some(d);
        }
    }
    if lower.chars().all(|c| c.is_ascii_digit()) && !lower.is_empty() {
        return lower.parse::<u32>().ok();
    }
    None
}

fn parse_cron_field(
    field: &str,
    min: u32,
    max: u32,
    is_month: bool,
    is_dow: bool,
) -> Option<HashSet<u32>> {
    let f = field.trim();
    if f.is_empty() {
        return None;
    }
    let mut set = HashSet::new();
    for raw_part in f.split(',') {
        let part = raw_part.trim();
        if part.is_empty() {
            return None;
        }
        let mut slash_iter = part.split('/');
        let range_part = slash_iter.next()?.trim();
        let step_part = slash_iter.next();
        if slash_iter.next().is_some() {
            return None;
        }
        let step = if let Some(sp) = step_part {
            let s: u32 = sp.trim().parse().ok()?;
            if s < 1 {
                return None;
            }
            s
        } else {
            1
        };

        let (start, mut end) = if range_part == "*" {
            (min, max)
        } else if let Some(dash) = range_part.find('-') {
            let lo_str = &range_part[..dash];
            let hi_str = &range_part[dash + 1..];
            if hi_str.contains('-') {
                return None;
            }
            let lo = parse_cron_atom(lo_str, is_month, is_dow)?;
            let hi = parse_cron_atom(hi_str, is_month, is_dow)?;
            (lo, hi)
        } else {
            let single = parse_cron_atom(range_part, is_month, is_dow)?;
            if step_part.is_some() {
                (single, max)
            } else {
                (single, single)
            }
        };

        if is_dow && end < start && end == 0 {
            end = 7;
        }
        let effective_max = if is_dow { 7 } else { max };
        if start < min || end > effective_max || start > end {
            return None;
        }

        let mut v = start;
        while v <= end {
            set.insert(if is_dow && v == 7 { 0 } else { v });
            v += step;
        }
    }
    Some(set)
}

#[derive(Debug, Clone)]
struct DateParts {
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    dow: u32,
}

fn weekday_to_num(w: Weekday) -> u32 {
    match w {
        Weekday::Sun => 0,
        Weekday::Mon => 1,
        Weekday::Tue => 2,
        Weekday::Wed => 3,
        Weekday::Thu => 4,
        Weekday::Fri => 5,
        Weekday::Sat => 6,
    }
}

fn date_parts_in_tz(dt: DateTime<Utc>, timezone: Option<&str>) -> Option<DateParts> {
    if let Some(tz_str) = timezone.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let tz: Tz = tz_str.parse().ok()?;
        let local_dt = dt.with_timezone(&tz);
        return Some(DateParts {
            year: local_dt.year(),
            month: local_dt.month(),
            day: local_dt.day(),
            hour: local_dt.hour(),
            minute: local_dt.minute(),
            dow: weekday_to_num(local_dt.weekday()),
        });
    }
    let local_dt = dt.with_timezone(&Local);
    Some(DateParts {
        year: local_dt.year(),
        month: local_dt.month(),
        day: local_dt.day(),
        hour: local_dt.hour(),
        minute: local_dt.minute(),
        dow: weekday_to_num(local_dt.weekday()),
    })
}

pub fn format_minute_bucket(dt: DateTime<Utc>, timezone: Option<&str>) -> Option<String> {
    let p = date_parts_in_tz(dt, timezone)?;
    Some(format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        p.year, p.month, p.day, p.hour, p.minute
    ))
}

pub fn matches_cron(cron_expr: &str, dt: DateTime<Utc>, timezone: Option<&str>) -> bool {
    let trimmed = cron_expr.trim();
    if trimmed.is_empty() {
        return false;
    }
    let expanded = expand_cron_shorthand(trimmed).unwrap_or(trimmed);
    let fields: Vec<&str> = expanded.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    let Some(parts) = date_parts_in_tz(dt, timezone) else {
        return false;
    };

    let (Some(min_set), Some(hr_set), Some(dom_set), Some(mon_set), Some(dow_set)) = (
        parse_cron_field(fields[0], 0, 59, false, false),
        parse_cron_field(fields[1], 0, 23, false, false),
        parse_cron_field(fields[2], 1, 31, false, false),
        parse_cron_field(fields[3], 1, 12, true, false),
        parse_cron_field(fields[4], 0, 6, false, true),
    ) else {
        return false;
    };

    if !min_set.contains(&parts.minute)
        || !hr_set.contains(&parts.hour)
        || !mon_set.contains(&parts.month)
    {
        return false;
    }

    let dom_star = fields[2].trim() == "*";
    let dow_star = fields[4].trim() == "*";
    if !dom_star && !dow_star {
        dom_set.contains(&parts.day) || dow_set.contains(&parts.dow)
    } else {
        dom_set.contains(&parts.day) && dow_set.contains(&parts.dow)
    }
}
