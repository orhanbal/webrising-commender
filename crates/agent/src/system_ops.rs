use anyhow::Result;
use serde_json::{json, Value};
use sysinfo::System;

pub fn info() -> Result<Value> {
    let mut system = System::new_all();
    system.refresh_all();

    Ok(json!({
        "hostname": System::host_name(),
        "os": System::name(),
        "osVersion": System::os_version(),
        "kernelVersion": System::kernel_version(),
        "cpuCount": system.cpus().len(),
        "totalMemory": system.total_memory(),
        "usedMemory": system.used_memory(),
        "uptimeSeconds": System::uptime()
    }))
}

/// RFC 3339 UTC timestamp for `secs` since the Unix epoch.
pub fn rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant), valid for the proleptic Gregorian calendar.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// The basic health of a pre-sign-in presence report (windows_helper.rs):
/// one CPU sample of about a quarter second, memory in use, and each fixed
/// disk once. Blocking. Used by the Windows helper service only.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn presence_metrics() -> crate::windows_helper::PresenceMetrics {
    use crate::windows_helper::{PresenceDisk, PresenceMetrics, PRESENCE_MAX_DISKS};
    let mut system = System::new();
    system.refresh_cpu_usage();
    system.refresh_memory();
    std::thread::sleep(
        sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(std::time::Duration::from_millis(250)),
    );
    system.refresh_cpu_usage();
    let total = system.total_memory();
    let mut available = system.available_memory();
    if available == 0 && total > 0 {
        available = total.saturating_sub(system.used_memory());
    }
    let mut disks: Vec<PresenceDisk> = Vec::new();
    for disk in sysinfo::Disks::new_with_refreshed_list().list() {
        let total_bytes = disk.total_space();
        let mount = disk.mount_point().to_string_lossy().into_owned();
        if total_bytes == 0 || disk.is_removable() || disks.iter().any(|d| d.mount == mount) {
            continue;
        }
        disks.push(PresenceDisk {
            mount,
            used_bytes: total_bytes.saturating_sub(disk.available_space()),
            total_bytes,
        });
        if disks.len() >= PRESENCE_MAX_DISKS {
            break;
        }
    }
    PresenceMetrics {
        cpu_percent: Some(f64::from(system.global_cpu_usage())),
        mem_used_bytes: (total > 0).then(|| total.saturating_sub(available)),
        mem_total_bytes: (total > 0).then_some(total),
        disks,
    }
}

fn percent(used: u64, total: u64) -> Value {
    if total == 0 {
        Value::Null
    } else {
        json!(((used as f64 / total as f64) * 1000.0).round() / 10.0)
    }
}

/// One bounded health snapshot (v1.2, AD1-04): CPU, memory, disks, network
/// counters and the top processes, in the common observation envelope
/// (`observedAt`, `source`, `limitations`). Read-only and cheap: one CPU
/// sample of about a quarter second.
pub fn health_snapshot(top: Option<usize>) -> Result<Value> {
    use sysinfo::{Disks, Networks, ProcessesToUpdate};
    let top = top.unwrap_or(5).clamp(1, 20);
    let mut system = System::new();
    system.refresh_cpu_usage();
    system.refresh_memory();
    system.refresh_processes(ProcessesToUpdate::All, true);
    std::thread::sleep(
        sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(std::time::Duration::from_millis(250)),
    );
    system.refresh_cpu_usage();
    system.refresh_processes(ProcessesToUpdate::All, true);

    let observed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let load = System::load_average();
    let mut limitations = vec![
        "CPU usage is one sample of about 250 ms, not an average".to_string(),
        "network counters are totals since the interface came up".to_string(),
    ];
    let load_value = if cfg!(windows) {
        limitations.push("load average is not available on Windows".into());
        Value::Null
    } else {
        json!({ "one": load.one, "five": load.five, "fifteen": load.fifteen })
    };

    let disks = Disks::new_with_refreshed_list();
    let disk_items = group_disks(
        disks
            .list()
            .iter()
            .filter(|d| d.total_space() > 0)
            .map(|d| DiskRow {
                device: d.name().to_string_lossy().into_owned(),
                mount: d.mount_point().to_string_lossy().into_owned(),
                file_system: d.file_system().to_string_lossy().into_owned(),
                total: d.total_space(),
                available: d.available_space(),
            })
            .collect(),
    );

    let networks = Networks::new_with_refreshed_list();
    let net_items = group_networks(
        networks
            .iter()
            .map(|(name, data)| NetRow {
                name: name.clone(),
                rx: data.total_received(),
                tx: data.total_transmitted(),
                rx_packets: data.total_packets_received(),
                tx_packets: data.total_packets_transmitted(),
                rx_errors: data.total_errors_on_received(),
                tx_errors: data.total_errors_on_transmitted(),
                ips: data
                    .ip_networks()
                    .iter()
                    .map(|n| n.addr)
                    .filter(shown_ip)
                    .map(|a| a.to_string())
                    .collect(),
            })
            .collect(),
    );

    let cpus = system.cpus().len().max(1) as f32;
    let process_rows: Vec<ProcessRow> = system
        .processes()
        .iter()
        .map(|(pid, p)| ProcessRow {
            pid: pid.as_u32(),
            name: p.name().to_string_lossy().into_owned(),
            cpu: p.cpu_usage() / cpus,
            memory: p.memory(),
        })
        .collect();
    let process_count = process_rows.len();
    let (by_cpu, by_memory) = top_process_groups(process_rows, top);

    let total = system.total_memory();
    let mut available = system.available_memory();
    if available == 0 && total > 0 {
        // Seen on macOS 26: the platform reports no "available" figure, which
        // would read as 100 % used. Fall back to total minus used and say so.
        available = total.saturating_sub(system.used_memory());
        limitations.push(
            "available memory estimated as total minus used (the OS reported none); caches may count as used"
                .into(),
        );
    }
    // GPUs and the CPU temperature (cached 15 s; never fails the snapshot).
    let (gpus, temperatures) = crate::hardware_ops::probe().fields();
    if cfg!(target_os = "macos") {
        limitations.push("GPU and CPU temperature are not read on macOS".into());
    } else if cfg!(windows) {
        limitations.push("CPU temperature is not read on Windows".into());
    }
    Ok(json!({
        "observedAt": rfc3339(observed),
        "source": "agent",
        "hostname": System::host_name(),
        "agentVersion": env!("CARGO_PKG_VERSION"),
        "os": System::long_os_version(),
        "kernel": System::kernel_version(),
        "uptimeSeconds": System::uptime(),
        // The gateway's "came back" check after a restart (machine_power):
        // Linux's boot id, and the boot time everywhere.
        "bootId": crate::power_ops::boot_id(),
        "bootTime": (System::boot_time() > 0).then(|| rfc3339(System::boot_time())),
        "cpu": {
            "count": system.cpus().len(),
            "usagePercent": (system.global_cpu_usage() * 10.0).round() / 10.0,
            "loadAverage": load_value,
        },
        "memory": {
            "totalBytes": total,
            "availableBytes": available,
            "usedPercent": percent(total.saturating_sub(available), total),
            "swapTotalBytes": system.total_swap(),
            "swapUsedBytes": system.used_swap(),
        },
        "disks": disk_items,
        "network": net_items,
        "topProcesses": { "byCpu": by_cpu, "byMemory": by_memory },
        "processCount": process_count,
        "gpus": gpus,
        "temperatures": temperatures,
        "limitations": limitations,
    }))
}

struct DiskRow {
    device: String,
    mount: String,
    file_system: String,
    total: u64,
    available: u64,
}

/// One entry per file system: bind mounts and container overlays of the same
/// device (same device name and sizes) are listed once, with the other mount
/// points under `alsoMountedAt`. Shortest mount point first ("/" before
/// "/var/lib/docker/...").
fn group_disks(mut rows: Vec<DiskRow>) -> Vec<Value> {
    rows.sort_by(|a, b| {
        a.mount
            .len()
            .cmp(&b.mount.len())
            .then(a.mount.cmp(&b.mount))
    });
    let mut groups: Vec<(DiskRow, Vec<String>)> = Vec::new();
    for row in rows {
        match groups.iter_mut().find(|(g, _)| {
            g.device == row.device && g.total == row.total && g.available == row.available
        }) {
            Some((_, others)) => others.push(row.mount),
            None => groups.push((row, Vec::new())),
        }
    }
    groups
        .into_iter()
        .take(32)
        .map(|(d, others)| {
            let used = d.total.saturating_sub(d.available);
            let mut item = json!({
                "mount": d.mount,
                "fileSystem": d.file_system,
                "totalBytes": d.total,
                "availableBytes": d.available,
                "usedPercent": percent(used, d.total),
            });
            if !others.is_empty() {
                item["mountCount"] = json!(others.len() + 1);
                item["alsoMountedAt"] = json!(others.into_iter().take(5).collect::<Vec<_>>());
            }
            item
        })
        .collect()
}

/// Virtual interfaces made by container runtimes and hypervisors.
fn is_virtual_interface(name: &str) -> bool {
    [
        "veth", "br-", "docker", "cni", "flannel", "cali", "virbr", "vnet", "tap", "kube-",
    ]
    .iter()
    .any(|p| name.starts_with(p))
}

struct NetRow {
    name: String,
    rx: u64,
    tx: u64,
    rx_packets: u64,
    tx_packets: u64,
    rx_errors: u64,
    tx_errors: u64,
    ips: Vec<String>,
}

/// Addresses worth showing on a card: not loopback, not IPv6 link-local.
fn shown_ip(addr: &std::net::IpAddr) -> bool {
    match addr {
        std::net::IpAddr::V4(a) => !a.is_loopback() && !a.is_unspecified(),
        std::net::IpAddr::V6(a) => {
            !a.is_loopback() && !a.is_unspecified() && (a.segments()[0] & 0xffc0) != 0xfe80
        }
    }
}

/// Real interfaces one by one, with their addresses and packet and error
/// totals; container and VM interfaces (veth*, br-*, docker0, ...) as one
/// summed entry, so a busy Docker host stays readable.
fn group_networks(mut rows: Vec<NetRow>) -> Vec<Value> {
    rows.sort_by(|a, b| a.name.cmp(&b.name));
    let (virtual_rows, real): (Vec<_>, Vec<_>) = rows
        .into_iter()
        .partition(|r| is_virtual_interface(&r.name));
    let mut items: Vec<Value> = real
        .into_iter()
        .take(31)
        .map(|r| {
            json!({
                "name": r.name,
                "receivedBytes": r.rx,
                "transmittedBytes": r.tx,
                "receivedPackets": r.rx_packets,
                "transmittedPackets": r.tx_packets,
                "receiveErrors": r.rx_errors,
                "transmitErrors": r.tx_errors,
                "addresses": r.ips.into_iter().take(4).collect::<Vec<_>>(),
            })
        })
        .collect();
    if !virtual_rows.is_empty() {
        let sum = |f: fn(&NetRow) -> u64| virtual_rows.iter().map(f).fold(0, u64::saturating_add);
        items.push(json!({
            "name": "container/virtual interfaces",
            "interfaceCount": virtual_rows.len(),
            "receivedBytes": sum(|r| r.rx),
            "transmittedBytes": sum(|r| r.tx),
            "receivedPackets": sum(|r| r.rx_packets),
            "transmittedPackets": sum(|r| r.tx_packets),
            "receiveErrors": sum(|r| r.rx_errors),
            "transmitErrors": sum(|r| r.tx_errors),
        }));
    }
    items
}

struct ProcessRow {
    pid: u32,
    name: String,
    cpu: f32,
    memory: u64,
}

/// Top processes by CPU and by memory, with same-named processes (worker
/// pools, browser helpers, many dockerd/containerd-shim copies) summed into
/// one row that carries `count` and up to five `pids`.
fn top_process_groups(rows: Vec<ProcessRow>, top: usize) -> (Vec<Value>, Vec<Value>) {
    let mut groups: Vec<(String, f32, u64, Vec<u32>)> = Vec::new();
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for row in rows {
        match index.get(&row.name) {
            Some(&i) => {
                let g = &mut groups[i];
                g.1 += row.cpu;
                g.2 = g.2.saturating_add(row.memory);
                g.3.push(row.pid);
            }
            None => {
                index.insert(row.name.clone(), groups.len());
                groups.push((row.name, row.cpu, row.memory, vec![row.pid]));
            }
        }
    }
    let render = |(name, cpu, memory, pids): &(String, f32, u64, Vec<u32>)| {
        let mut sorted = pids.clone();
        sorted.sort_unstable();
        let mut item = json!({
            "pid": sorted[0],
            "name": name,
            "cpuPercent": (cpu * 10.0).round() / 10.0,
            "memoryBytes": memory,
        });
        if sorted.len() > 1 {
            item["count"] = json!(sorted.len());
            item["pids"] = json!(sorted.into_iter().take(5).collect::<Vec<_>>());
        }
        item
    };
    groups.sort_by(|a, b| b.1.total_cmp(&a.1));
    let by_cpu = groups.iter().take(top).map(render).collect();
    groups.sort_by_key(|g| std::cmp::Reverse(g.2));
    let by_memory = groups.iter().take(top).map(render).collect();
    (by_cpu, by_memory)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence_metrics_read_this_machine_within_bounds() {
        let m = presence_metrics();
        let cpu = m.cpu_percent.unwrap();
        assert!((0.0..=100.0).contains(&cpu), "{cpu}");
        assert!(m.mem_total_bytes.unwrap() > 0);
        assert!(m.mem_used_bytes.unwrap() <= m.mem_total_bytes.unwrap());
        assert!(m.disks.len() <= crate::windows_helper::PRESENCE_MAX_DISKS);
        for d in &m.disks {
            assert!(d.used_bytes <= d.total_bytes);
        }
        let body = crate::windows_helper::presence_body(System::boot_time(), &m);
        assert!(body["bootedAt"].as_str().is_some_and(|t| t.ends_with('Z')));
    }

    #[test]
    fn bind_mounts_of_one_disk_are_listed_once() {
        let disk = |device: &str, mount: &str, total: u64, available: u64| DiskRow {
            device: device.into(),
            mount: mount.into(),
            file_system: "ext4".into(),
            total,
            available,
        };
        let items = group_disks(vec![
            disk("/dev/vda1", "/etc/hosts", 100, 40),
            disk("/dev/vda1", "/", 100, 40),
            disk("/dev/vda1", "/etc/resolv.conf", 100, 40),
            disk("/dev/vdb", "/data", 500, 400),
        ]);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["mount"], "/");
        assert_eq!(items[0]["mountCount"], 3);
        assert_eq!(
            items[0]["alsoMountedAt"],
            json!(["/etc/hosts", "/etc/resolv.conf"])
        );
        assert_eq!(items[1]["mount"], "/data");
        assert!(items[1].get("alsoMountedAt").is_none());
    }

    #[test]
    fn container_interfaces_are_summed() {
        let row = |name: &str, rx, tx, ips: &[&str]| NetRow {
            name: name.into(),
            rx,
            tx,
            rx_packets: rx / 10,
            tx_packets: tx / 10,
            rx_errors: 1,
            tx_errors: 0,
            ips: ips.iter().map(|s| s.to_string()).collect(),
        };
        let items = group_networks(vec![
            row("vethabc", 10, 1, &[]),
            row("eth0", 1000, 500, &["203.0.113.5", "2001:db8::5"]),
            row("docker0", 5, 5, &["172.17.0.1"]),
            row("br-123", 1, 1, &[]),
            row("lo", 7, 7, &[]),
        ]);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["name"], "eth0");
        assert_eq!(items[1]["name"], "lo");
        assert_eq!(items[2]["interfaceCount"], 3);
        assert_eq!(items[2]["receivedBytes"], 16);
        assert_eq!(items[2]["receiveErrors"], 3);
        assert_eq!(items[0]["addresses"][1], "2001:db8::5");
        assert_eq!(items[0]["receivedPackets"], 100);
    }

    #[test]
    fn card_addresses_skip_loopback_and_link_local() {
        let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
        assert!(shown_ip(&ip("192.168.1.10")));
        assert!(shown_ip(&ip("2001:db8::1")));
        assert!(!shown_ip(&ip("127.0.0.1")));
        assert!(!shown_ip(&ip("::1")));
        assert!(!shown_ip(&ip("fe80::1")));
    }

    #[test]
    fn same_named_processes_are_one_row() {
        let p = |pid, name: &str, cpu, memory| ProcessRow {
            pid,
            name: name.into(),
            cpu,
            memory,
        };
        let (by_cpu, by_memory) = top_process_groups(
            vec![
                p(30, "dockerd", 1.0, 100),
                p(10, "dockerd", 2.0, 100),
                p(20, "node", 2.5, 500),
                p(40, "dockerd", 0.5, 100),
            ],
            5,
        );
        assert_eq!(by_cpu[0]["name"], "dockerd");
        assert_eq!(by_cpu[0]["cpuPercent"], 3.5);
        assert_eq!(by_cpu[0]["count"], 3);
        assert_eq!(by_cpu[0]["pid"], 10);
        assert_eq!(by_cpu[0]["pids"], json!([10, 30, 40]));
        assert_eq!(by_memory[0]["name"], "node");
        assert!(by_memory[0].get("count").is_none());
        assert_eq!(top_process_groups(vec![], 3).0.len(), 0);
    }

    #[test]
    fn formats_rfc3339() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(rfc3339(1_793_916_000), "2026-11-05T22:00:00Z");
    }

    #[test]
    fn snapshot_is_bounded_and_shaped() {
        let snap = health_snapshot(Some(3)).unwrap();
        assert!(snap["observedAt"].as_str().unwrap().ends_with('Z'));
        assert!(snap["cpu"]["count"].as_u64().unwrap() >= 1);
        assert!(snap["memory"]["totalBytes"].as_u64().unwrap() > 0);
        assert!(snap["topProcesses"]["byCpu"].as_array().unwrap().len() <= 3);
        assert!(snap["topProcesses"]["byMemory"].as_array().unwrap().len() <= 3);
        assert!(snap["disks"].as_array().unwrap().len() <= 32);
        assert!(!snap["limitations"].as_array().unwrap().is_empty());
        assert!(snap["gpus"].as_array().unwrap().len() <= 16);
        assert!(snap["temperatures"]
            .as_object()
            .unwrap()
            .contains_key("cpuC"));
        let wide = health_snapshot(Some(500)).unwrap();
        assert!(wide["topProcesses"]["byCpu"].as_array().unwrap().len() <= 20);
    }
}
