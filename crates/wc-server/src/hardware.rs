//! GPUs and temperatures (P5d, INF-14): what the overview and the agent's
//! health snapshot report about graphics cards and the CPU's temperature.
//!
//! Two ways in, one set of rules: on an SSH server a fixed `sh` snippet in
//! the overview script prints the sysfs values and nvidia-smi's CSV
//! ([`hardware_script`]); on the agent's own Linux machine [`read_sysfs`]
//! reads the same files directly. Both produce the same records
//! ([`DrmCard`], [`HwmonSensor`], [`ThermalZone`]), and [`gpus_from`] and
//! [`cpu_temperature`] turn them into what the apps show.
//!
//! Sources: NVIDIA through `nvidia-smi` (when installed), AMD through
//! /sys/class/drm/card*/device (gpu_busy_percent, mem_info_vram_*, its
//! hwmon temp1_input), the CPU through /sys/class/hwmon (coretemp "Package
//! id", k10temp/zenpower "Tdie"/"Tctl") or else /sys/class/thermal. Nothing
//! needs root; anything unreadable is simply left out.

use std::path::Path;

use serde::Serialize;

/// At most this many GPUs are reported.
pub const MAX_GPUS: usize = 16;

/// nvidia-smi's arguments: one CSV line per GPU, no header, no units.
pub const NVIDIA_SMI_ARGS: [&str; 2] = [
    "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
    "--format=csv,noheader,nounits",
];

/// How long nvidia-smi may take (it can hang on a wedged driver).
pub const NVIDIA_SMI_TIMEOUT_SECS: u64 = 5;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub index: u32,
    pub name: String,
    /// "nvidia", "amd", "intel", "apple" or "other".
    pub vendor: String,
    /// Percent busy (0-100).
    pub utilization: Option<f64>,
    pub memory_used_mb: Option<f64>,
    pub memory_total_mb: Option<f64>,
    pub temperature_c: Option<f64>,
    pub power_w: Option<f64>,
}

#[derive(Serialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Temperatures {
    /// The hottest CPU package (or core) sensor, °C.
    pub cpu_c: Option<f64>,
}

/// One /sys/class/drm/cardN of a graphics card.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DrmCard {
    /// The card number (N of cardN).
    pub card: u32,
    /// PCI vendor id, e.g. "0x1002" (AMD).
    pub vendor: String,
    pub busy_percent: Option<f64>,
    pub vram_used_bytes: Option<u64>,
    pub vram_total_bytes: Option<u64>,
    /// The card's hwmon temp1_input, millidegrees.
    pub temp_milli: Option<i64>,
    pub product: String,
}

/// One tempN_input of a /sys/class/hwmon chip.
#[derive(Debug, Clone, PartialEq)]
pub struct HwmonSensor {
    /// The chip's `name` (coretemp, k10temp, zenpower, amdgpu, nvme...).
    pub chip: String,
    /// tempN_label ("" when there is none).
    pub label: String,
    pub milli: i64,
}

/// One /sys/class/thermal/thermal_zoneN.
#[derive(Debug, Clone, PartialEq)]
pub struct ThermalZone {
    pub kind: String,
    pub milli: i64,
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// A plausible temperature from millidegrees: 0 and nonsense are no reading.
fn celsius(milli: i64) -> Option<f64> {
    let c = milli as f64 / 1000.0;
    (c > 0.0 && c < 150.0).then(|| round1(c))
}

fn csv_number(field: &str) -> Option<f64> {
    let v: f64 = field.trim().parse().ok()?;
    v.is_finite().then_some(v)
}

/// nvidia-smi's CSV (see [`NVIDIA_SMI_ARGS`]): "[N/A]" and "[Not Supported]"
/// become null. A name with a comma in it is kept whole.
pub fn parse_nvidia_smi(text: &str) -> Vec<Gpu> {
    let mut out = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split(',').map(str::trim).collect();
        if fields.len() < 7 {
            continue;
        }
        let Ok(index) = fields[0].parse::<u32>() else {
            continue;
        };
        let n = fields.len();
        let name = fields[1..n - 5].join(", ");
        let values: Vec<Option<f64>> = fields[n - 5..].iter().map(|f| csv_number(f)).collect();
        out.push(Gpu {
            index,
            name: clean_name(&name, "NVIDIA GPU"),
            vendor: "nvidia".into(),
            utilization: values[0].map(|v| v.clamp(0.0, 100.0)),
            memory_used_mb: values[1].filter(|v| *v >= 0.0),
            memory_total_mb: values[2].filter(|v| *v > 0.0),
            temperature_c: values[3].filter(|v| *v > 0.0 && *v < 150.0),
            power_w: values[4].filter(|v| *v >= 0.0).map(round1),
        });
        if out.len() >= MAX_GPUS {
            break;
        }
    }
    out
}

fn clean_name(raw: &str, fallback: &str) -> String {
    let name: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect::<String>()
        .trim()
        .to_owned();
    if name.is_empty() {
        fallback.to_owned()
    } else {
        name
    }
}

fn mb(bytes: u64) -> f64 {
    round1(bytes as f64 / (1024.0 * 1024.0))
}

/// NVIDIA first (nvidia-smi), then AMD cards from sysfs, numbered after
/// them; at most [`MAX_GPUS`].
pub fn gpus_from(mut nvidia: Vec<Gpu>, cards: &[DrmCard]) -> Vec<Gpu> {
    let first = nvidia.iter().map(|g| g.index + 1).max().unwrap_or(0);
    let mut amd: Vec<&DrmCard> = cards
        .iter()
        .filter(|c| c.vendor.eq_ignore_ascii_case("0x1002"))
        .filter(|c| c.busy_percent.is_some() || c.vram_total_bytes.is_some())
        .collect();
    amd.sort_by_key(|c| c.card);
    for (index, card) in (first..).zip(amd) {
        nvidia.push(Gpu {
            index,
            name: clean_name(&card.product, "AMD GPU"),
            vendor: "amd".into(),
            utilization: card.busy_percent.map(|v| v.clamp(0.0, 100.0)),
            memory_used_mb: card.vram_used_bytes.map(mb),
            memory_total_mb: card.vram_total_bytes.filter(|v| *v > 0).map(mb),
            temperature_c: card.temp_milli.and_then(celsius),
            power_w: None,
        });
    }
    nvidia.truncate(MAX_GPUS);
    nvidia
}

fn max_of(values: impl Iterator<Item = f64>) -> Option<f64> {
    values.fold(None, |m: Option<f64>, v| Some(m.map_or(v, |m| m.max(v))))
}

/// The hottest CPU sensor: hwmon coretemp packages (else its cores),
/// k10temp/zenpower Tdie (else Tctl, else the CCDs); without those the
/// thermal zones x86_pkg_temp, then a zone named for the CPU, then acpitz.
pub fn cpu_temperature(hwmon: &[HwmonSensor], zones: &[ThermalZone]) -> Option<f64> {
    let pick = |chips: &[&str], prefixes: &[&str]| {
        max_of(
            hwmon
                .iter()
                .filter(|s| chips.contains(&s.chip.as_str()))
                .filter(|s| prefixes.iter().any(|p| s.label.starts_with(p)))
                .filter_map(|s| celsius(s.milli)),
        )
    };
    let intel = pick(&["coretemp"], &["Package id"]).or_else(|| pick(&["coretemp"], &["Core"]));
    let amd = pick(&["k10temp", "zenpower"], &["Tdie"])
        .or_else(|| pick(&["k10temp", "zenpower"], &["Tctl"]))
        .or_else(|| pick(&["k10temp", "zenpower"], &["Tccd"]));
    if let Some(c) = max_of(intel.into_iter().chain(amd)) {
        return Some(c);
    }
    let zone = |test: &dyn Fn(&str) -> bool| {
        max_of(
            zones
                .iter()
                .filter(|z| test(&z.kind.to_ascii_lowercase()))
                .filter_map(|z| celsius(z.milli)),
        )
    };
    zone(&|k| k == "x86_pkg_temp")
        .or_else(|| zone(&|k| k.contains("cpu")))
        .or_else(|| zone(&|k| k.starts_with("acpitz")))
}

// ---- the overview script ---------------------------------------------------

/// The `sh` snippet the overview runs (`root` is "" on a server; a test
/// points it at a fake sysfs tree). Prints `@@nvsmi` (nvidia-smi's CSV,
/// within [`NVIDIA_SMI_TIMEOUT_SECS`] when `timeout` exists), `@@hwmon`
/// (chip|label|millidegrees), `@@thermal` (type|millidegrees) and `@@drm`
/// (card|vendor|busy|vram used|vram total|temp|product).
pub fn hardware_script(root: &str) -> String {
    let args = NVIDIA_SMI_ARGS.join(" ");
    let t = NVIDIA_SMI_TIMEOUT_SECS;
    format!(
        r#"H={root}
echo @@nvsmi; if command -v nvidia-smi >/dev/null 2>&1; then if command -v timeout >/dev/null 2>&1; then timeout {t} nvidia-smi {args} 2>/dev/null; else nvidia-smi {args} 2>/dev/null; fi; fi
echo @@hwmon; for d in "$H"/sys/class/hwmon/hwmon*; do [ -r "$d/name" ] || continue; n=$(cat "$d/name" 2>/dev/null); for f in "$d"/temp*_input; do [ -r "$f" ] || continue; echo "$n|$(cat "${{f%_input}}_label" 2>/dev/null)|$(cat "$f" 2>/dev/null)"; done; done
echo @@thermal; for z in "$H"/sys/class/thermal/thermal_zone*; do [ -r "$z/temp" ] || continue; echo "$(cat "$z/type" 2>/dev/null)|$(cat "$z/temp" 2>/dev/null)"; done
echo @@drm; for c in "$H"/sys/class/drm/card*; do b=${{c##*/}}; case "$b" in *-*) continue;; esac; v="$c/device"; [ -r "$v/vendor" ] || continue; tp=; for x in "$v"/hwmon/hwmon*/temp1_input; do [ -r "$x" ] && tp=$(cat "$x" 2>/dev/null) && break; done; echo "${{b#card}}|$(cat "$v/vendor" 2>/dev/null)|$(cat "$v/gpu_busy_percent" 2>/dev/null)|$(cat "$v/mem_info_vram_used" 2>/dev/null)|$(cat "$v/mem_info_vram_total" 2>/dev/null)|$tp|$(cat "$v/product_name" 2>/dev/null | head -1)"; done
"#
    )
}

fn int(s: &str) -> Option<i64> {
    s.trim().parse().ok()
}

/// The `@@hwmon` lines.
pub fn parse_hwmon_lines(lines: &[String]) -> Vec<HwmonSensor> {
    lines
        .iter()
        .filter_map(|l| {
            let mut f = l.splitn(3, '|');
            let chip = f.next()?.trim().to_owned();
            let label = f.next()?.trim().to_owned();
            let milli = int(f.next()?)?;
            Some(HwmonSensor { chip, label, milli })
        })
        .take(512)
        .collect()
}

/// The `@@thermal` lines.
pub fn parse_thermal_lines(lines: &[String]) -> Vec<ThermalZone> {
    lines
        .iter()
        .filter_map(|l| {
            let (kind, milli) = l.rsplit_once('|')?;
            Some(ThermalZone {
                kind: kind.trim().to_owned(),
                milli: int(milli)?,
            })
        })
        .take(256)
        .collect()
}

/// The `@@drm` lines.
pub fn parse_drm_lines(lines: &[String]) -> Vec<DrmCard> {
    lines
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.splitn(7, '|').collect();
            if f.len() < 6 {
                return None;
            }
            Some(DrmCard {
                card: f[0].trim().parse().ok()?,
                vendor: f[1].trim().to_owned(),
                busy_percent: csv_number(f[2]),
                vram_used_bytes: f[3].trim().parse().ok(),
                vram_total_bytes: f[4].trim().parse().ok(),
                temp_milli: int(f[5]),
                product: f.get(6).map(|s| s.trim().to_owned()).unwrap_or_default(),
            })
        })
        .take(64)
        .collect()
}

/// GPUs and temperatures from the overview script's sections.
pub fn from_sections(
    s: &std::collections::HashMap<String, Vec<String>>,
) -> (Vec<Gpu>, Temperatures) {
    let empty = Vec::new();
    let get = |name: &str| s.get(name).unwrap_or(&empty);
    let nvidia = parse_nvidia_smi(&get("nvsmi").join("\n"));
    let gpus = gpus_from(nvidia, &parse_drm_lines(get("drm")));
    let cpu_c = cpu_temperature(
        &parse_hwmon_lines(get("hwmon")),
        &parse_thermal_lines(get("thermal")),
    );
    (gpus, Temperatures { cpu_c })
}

// ---- reading sysfs directly (the agent) -------------------------------------

fn read_trim(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let first = text.lines().next().unwrap_or("");
    Some(
        first
            .chars()
            .take(256)
            .collect::<String>()
            .trim()
            .to_owned(),
    )
}

fn sorted_entries(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut v: Vec<_> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.path()).collect())
        .unwrap_or_default();
    v.sort();
    v
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The sysfs records under `root` ("/" on the machine itself): the same as
/// [`hardware_script`] prints, without nvidia-smi.
pub fn read_sysfs(root: &Path) -> (Vec<DrmCard>, Vec<HwmonSensor>, Vec<ThermalZone>) {
    let mut hwmon = Vec::new();
    for dir in sorted_entries(&root.join("sys/class/hwmon")) {
        if !file_name(&dir).starts_with("hwmon") {
            continue;
        }
        let Some(chip) = read_trim(&dir.join("name")) else {
            continue;
        };
        for f in sorted_entries(&dir) {
            let name = file_name(&f);
            let Some(stem) = name
                .strip_prefix("temp")
                .and_then(|n| n.strip_suffix("_input"))
            else {
                continue;
            };
            let Some(milli) = read_trim(&f).as_deref().and_then(int) else {
                continue;
            };
            let label = read_trim(&dir.join(format!("temp{stem}_label"))).unwrap_or_default();
            hwmon.push(HwmonSensor {
                chip: chip.clone(),
                label,
                milli,
            });
            if hwmon.len() >= 512 {
                break;
            }
        }
    }

    let mut zones = Vec::new();
    for z in sorted_entries(&root.join("sys/class/thermal")) {
        if !file_name(&z).starts_with("thermal_zone") {
            continue;
        }
        let Some(milli) = read_trim(&z.join("temp")).as_deref().and_then(int) else {
            continue;
        };
        zones.push(ThermalZone {
            kind: read_trim(&z.join("type")).unwrap_or_default(),
            milli,
        });
    }

    let mut cards = Vec::new();
    for c in sorted_entries(&root.join("sys/class/drm")) {
        let Some(card) = file_name(&c)
            .strip_prefix("card")
            .and_then(|n| n.parse::<u32>().ok())
        else {
            continue;
        };
        let dev = c.join("device");
        let Some(vendor) = read_trim(&dev.join("vendor")) else {
            continue;
        };
        let temp_milli = sorted_entries(&dev.join("hwmon"))
            .into_iter()
            .find_map(|h| read_trim(&h.join("temp1_input")).as_deref().and_then(int));
        cards.push(DrmCard {
            card,
            vendor,
            busy_percent: read_trim(&dev.join("gpu_busy_percent"))
                .as_deref()
                .and_then(csv_number),
            vram_used_bytes: read_trim(&dev.join("mem_info_vram_used"))
                .and_then(|v| v.parse().ok()),
            vram_total_bytes: read_trim(&dev.join("mem_info_vram_total"))
                .and_then(|v| v.parse().ok()),
            temp_milli,
            product: read_trim(&dev.join("product_name")).unwrap_or_default(),
        });
        if cards.len() >= 64 {
            break;
        }
    }
    (cards, hwmon, zones)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::path::PathBuf;

    pub const NVIDIA_CSV: &str = "0, NVIDIA GeForce RTX 4090, 37, 10240, 24564, 71, 215.43\n1, NVIDIA A100-SXM4-80GB, [N/A], 12, 81920, [Not Supported], [N/A]\nnot a gpu line\n";

    /// A fake sysfs tree: an Intel CPU (coretemp, two packages), an AMD
    /// card with VRAM and temperature, an Intel iGPU (ignored), thermal
    /// zones, and an nvme sensor (not the CPU).
    pub fn fake_sysfs(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "wc-hw-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let w = |p: &str, v: &str| {
            let path = root.join(p);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, format!("{v}\n")).unwrap();
        };
        w("sys/class/hwmon/hwmon0/name", "coretemp");
        w("sys/class/hwmon/hwmon0/temp1_label", "Package id 0");
        w("sys/class/hwmon/hwmon0/temp1_input", "61000");
        w("sys/class/hwmon/hwmon0/temp2_label", "Core 0");
        w("sys/class/hwmon/hwmon0/temp2_input", "88000");
        w("sys/class/hwmon/hwmon0/temp3_label", "Package id 1");
        w("sys/class/hwmon/hwmon0/temp3_input", "67500");
        w("sys/class/hwmon/hwmon1/name", "nvme");
        w("sys/class/hwmon/hwmon1/temp1_label", "Composite");
        w("sys/class/hwmon/hwmon1/temp1_input", "99000");
        w("sys/class/thermal/thermal_zone0/type", "acpitz");
        w("sys/class/thermal/thermal_zone0/temp", "40000");
        w("sys/class/thermal/thermal_zone1/type", "x86_pkg_temp");
        w("sys/class/thermal/thermal_zone1/temp", "66000");
        w("sys/class/drm/card1/device/vendor", "0x1002");
        w("sys/class/drm/card1/device/gpu_busy_percent", "12");
        w(
            "sys/class/drm/card1/device/mem_info_vram_used",
            "1073741824",
        );
        w(
            "sys/class/drm/card1/device/mem_info_vram_total",
            "8589934592",
        );
        w(
            "sys/class/drm/card1/device/hwmon/hwmon5/temp1_input",
            "54000",
        );
        w("sys/class/drm/card1/device/product_name", "Radeon RX 7600");
        w("sys/class/drm/card0/device/vendor", "0x8086");
        // A connector, not a card.
        w("sys/class/drm/card1-DP-1/status", "connected");
        root
    }

    #[test]
    fn nvidia_smi_csv_is_parsed_with_missing_values_as_null() {
        let g = parse_nvidia_smi(NVIDIA_CSV);
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].name, "NVIDIA GeForce RTX 4090");
        assert_eq!(g[0].vendor, "nvidia");
        assert_eq!(g[0].utilization, Some(37.0));
        assert_eq!(g[0].memory_used_mb, Some(10240.0));
        assert_eq!(g[0].memory_total_mb, Some(24564.0));
        assert_eq!(g[0].temperature_c, Some(71.0));
        assert_eq!(g[0].power_w, Some(215.4));
        assert_eq!(g[1].index, 1);
        assert_eq!(g[1].utilization, None);
        assert_eq!(g[1].temperature_c, None);
        assert_eq!(g[1].power_w, None);
        let v = serde_json::to_value(&g[1]).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"index": 1, "name": "NVIDIA A100-SXM4-80GB", "vendor": "nvidia",
                "utilization": null, "memoryUsedMb": 12.0, "memoryTotalMb": 81920.0,
                "temperatureC": null, "powerW": null})
        );
        // A comma inside the name.
        let odd = parse_nvidia_smi("3, Quadro, Special, 5, 1, 2, 40, 30\n");
        assert_eq!(odd[0].name, "Quadro, Special");
        assert_eq!(odd[0].temperature_c, Some(40.0));
        assert!(parse_nvidia_smi("").is_empty());
        let many: String = (0..40)
            .map(|i| format!("{i}, G, 1, 1, 2, 50, 10\n"))
            .collect();
        assert_eq!(parse_nvidia_smi(&many).len(), MAX_GPUS);
    }

    #[test]
    fn cpu_temperature_prefers_packages_then_amd_dies_then_zones() {
        let s = |chip: &str, label: &str, milli: i64| HwmonSensor {
            chip: chip.into(),
            label: label.into(),
            milli,
        };
        let z = |kind: &str, milli: i64| ThermalZone {
            kind: kind.into(),
            milli,
        };
        // Packages win over a hotter core.
        assert_eq!(
            cpu_temperature(
                &[
                    s("coretemp", "Package id 0", 61000),
                    s("coretemp", "Core 1", 90000)
                ],
                &[]
            ),
            Some(61.0)
        );
        assert_eq!(
            cpu_temperature(&[s("coretemp", "Core 1", 72500)], &[]),
            Some(72.5)
        );
        // Tdie over Tctl (Tctl can carry an offset).
        assert_eq!(
            cpu_temperature(
                &[s("k10temp", "Tctl", 75000), s("k10temp", "Tdie", 48000)],
                &[]
            ),
            Some(48.0)
        );
        assert_eq!(
            cpu_temperature(&[s("k10temp", "Tctl", 63250)], &[]),
            Some(63.3)
        );
        assert_eq!(
            cpu_temperature(&[s("zenpower", "Tccd1", 55000)], &[]),
            Some(55.0)
        );
        // Not a CPU chip; the zones decide.
        let zones = [z("acpitz", 40000), z("x86_pkg_temp", 66000)];
        assert_eq!(
            cpu_temperature(&[s("nvme", "Composite", 99000)], &zones),
            Some(66.0)
        );
        assert_eq!(
            cpu_temperature(&[], &[z("acpitz", 40000), z("cpu-thermal", 51000)]),
            Some(51.0)
        );
        assert_eq!(
            cpu_temperature(&[], &[z("acpitz", 40000), z("acpitz", 0)]),
            Some(40.0)
        );
        assert_eq!(cpu_temperature(&[], &[z("iwlwifi_1", 30000)]), None);
        assert_eq!(cpu_temperature(&[], &[]), None);
    }

    #[test]
    fn amd_cards_follow_nvidia_and_other_vendors_are_skipped() {
        let nvidia = parse_nvidia_smi(NVIDIA_CSV);
        let cards = [
            DrmCard {
                card: 0,
                vendor: "0x8086".into(),
                busy_percent: Some(5.0),
                ..Default::default()
            },
            DrmCard {
                card: 1,
                vendor: "0x1002".into(),
                busy_percent: Some(140.0),
                vram_used_bytes: Some(1 << 30),
                vram_total_bytes: Some(8 << 30),
                temp_milli: Some(54000),
                product: String::new(),
            },
        ];
        let g = gpus_from(nvidia, &cards);
        assert_eq!(g.len(), 3);
        assert_eq!(g[2].index, 2);
        assert_eq!(g[2].vendor, "amd");
        assert_eq!(g[2].name, "AMD GPU");
        assert_eq!(g[2].utilization, Some(100.0));
        assert_eq!(g[2].memory_used_mb, Some(1024.0));
        assert_eq!(g[2].memory_total_mb, Some(8192.0));
        assert_eq!(g[2].temperature_c, Some(54.0));
        assert_eq!(gpus_from(vec![], &cards)[0].index, 0);
    }

    #[test]
    fn a_fake_sysfs_tree_is_read_directly() {
        let root = fake_sysfs("direct");
        let (cards, hwmon, zones) = read_sysfs(&root);
        assert_eq!(cards.len(), 2, "{cards:?}");
        assert_eq!(hwmon.len(), 4, "{hwmon:?}");
        assert_eq!(zones.len(), 2);
        let gpus = gpus_from(vec![], &cards);
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].name, "Radeon RX 7600");
        assert_eq!(gpus[0].memory_total_mb, Some(8192.0));
        assert_eq!(gpus[0].temperature_c, Some(54.0));
        assert_eq!(cpu_temperature(&hwmon, &zones), Some(67.5));
        let (none_cards, none_hw, none_zones) = read_sysfs(&root.join("missing"));
        assert!(none_cards.is_empty() && none_hw.is_empty() && none_zones.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// The overview script prints the same records as the direct reader.
    #[cfg(unix)]
    #[test]
    fn the_script_reads_the_same_tree_as_the_direct_reader() {
        let root = fake_sysfs("script");
        // A fake nvidia-smi on PATH, written by a child process so that no
        // write handle of this (multi-threaded) test process can make it
        // busy (ETXTBSY) when the script runs it.
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let smi = bin.join("nvidia-smi");
        let made = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!(
                "printf '#!/bin/sh\\ncat <<EOF\\n%s\\nEOF\\n' \"$1\" > {f} && chmod 755 {f}",
                f = crate::quote(&smi.display().to_string())
            ))
            .arg("sh")
            .arg(NVIDIA_CSV.trim_end())
            .status()
            .unwrap();
        assert!(made.success());
        let script = format!(
            "PATH={}:$PATH\n{}",
            crate::quote(&bin.display().to_string()),
            hardware_script(&crate::quote(&root.display().to_string()))
        );
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let s = crate::sections(&text);
        let (direct_cards, direct_hw, direct_zones) = read_sysfs(&root);
        assert_eq!(parse_drm_lines(&s["drm"]), direct_cards, "{text}");
        assert_eq!(parse_hwmon_lines(&s["hwmon"]), direct_hw, "{text}");
        assert_eq!(parse_thermal_lines(&s["thermal"]), direct_zones, "{text}");
        let (gpus, t) = from_sections(&s);
        assert_eq!(gpus.len(), 3, "{text}");
        assert_eq!(gpus[0].temperature_c, Some(71.0));
        assert_eq!(gpus[2].name, "Radeon RX 7600");
        assert_eq!(t.cpu_c, Some(67.5));
        std::fs::remove_dir_all(root).unwrap();
    }
}
