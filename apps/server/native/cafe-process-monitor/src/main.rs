//! Persistent cross-platform process-tree sampler for Cafe Code Process
//! Diagnostics and ProcessResourceMonitor.
//!
//! Keeps one long-lived `sysinfo::System` instance open so CPU utilization is
//! measured directly via native OS APIs (`proc_pidinfo`/`sysctl` on macOS,
//! `/proc` on Linux, Win32 process APIs on Windows) without repeatedly spawning
//! `ps` or `powershell.exe` / WMI queries.
//!
//! Protocol (line-delimited JSON on stdin/stdout):
//!   --probe             -> prints "cafe-process-monitor-v1\n" and exits 0.
//!   stdin request line  -> {"rootPid": <u32?>}
//!   stdout reply line   -> {"rows": [ProcessRow, ...]}
//!   stdin EOF           -> exits 0 cleanly.

use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::io::{self, BufRead, BufReader, Write};
use std::process::ExitCode;

use serde::{Deserialize, Serialize};
use sysinfo::{ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System, UpdateKind};

const PROBE_REPLY: &str = "cafe-process-monitor-v1\n";
const MAX_REQUEST_LINE_BYTES: usize = 16 * 1024;
const MAX_COMMAND_CHARS: usize = 2_048;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleRequest {
    #[serde(default)]
    root_pid: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessRow {
    pid: u32,
    ppid: u32,
    pgid: Option<i32>,
    status: String,
    cpu_percent: f64,
    rss_bytes: u64,
    elapsed: String,
    command: String,
}

#[derive(Serialize)]
struct SampleResponse {
    rows: Vec<ProcessRow>,
}

#[cfg(unix)]
fn ignore_sigpipe() {
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

#[cfg(not(unix))]
fn ignore_sigpipe() {}

#[cfg(unix)]
fn read_pgid(pid: u32) -> Option<i32> {
    let raw = i32::try_from(pid).ok()?;
    let pgid = unsafe { libc::getpgid(raw) };
    if pgid >= 0 {
        Some(pgid)
    } else {
        None
    }
}

#[cfg(not(unix))]
fn read_pgid(_pid: u32) -> Option<i32> {
    None
}

fn format_status(status: ProcessStatus) -> String {
    match status {
        ProcessStatus::Run => "R".to_owned(),
        ProcessStatus::Sleep => "S".to_owned(),
        ProcessStatus::Idle => "I".to_owned(),
        ProcessStatus::Stop => "T".to_owned(),
        ProcessStatus::Zombie => "Z".to_owned(),
        ProcessStatus::Dead => "X".to_owned(),
        ProcessStatus::UninterruptibleDiskSleep => "D".to_owned(),
        ProcessStatus::Parked => "P".to_owned(),
        other => format!("{other:?}"),
    }
}

fn format_elapsed(seconds: u64) -> String {
    let days = seconds / 86_400;
    let hours = (seconds % 86_400) / 3_600;
    let minutes = (seconds % 3_600) / 60;
    let secs = seconds % 60;
    if days > 0 {
        format!("{days}-{hours:02}:{minutes:02}:{secs:02}")
    } else if hours > 0 {
        format!("{hours:02}:{minutes:02}:{secs:02}")
    } else {
        format!("{minutes:02}:{secs:02}")
    }
}

fn format_command(process: &sysinfo::Process) -> String {
    let mut joined = String::new();
    for (index, arg) in process.cmd().iter().enumerate() {
        if index > 0 {
            joined.push(' ');
        }
        let lossy = arg.to_string_lossy();
        if joined.len().saturating_add(lossy.len()) >= MAX_COMMAND_CHARS {
            let remaining = MAX_COMMAND_CHARS.saturating_sub(joined.len());
            if remaining > 0 {
                for ch in lossy.chars().take(remaining) {
                    joined.push(ch);
                }
            }
            break;
        }
        joined.push_str(&lossy);
    }
    let trimmed = joined.trim();
    if !trimmed.is_empty() {
        return trimmed.to_owned();
    }
    let name = process.name().to_string_lossy();
    let name_trimmed = name.trim();
    if !name_trimmed.is_empty() {
        return name_trimmed.chars().take(MAX_COMMAND_CHARS).collect();
    }
    "n/a".to_owned()
}

fn collect_rows(system: &mut System, root_pid: Option<u32>, self_pid: u32) -> Vec<ProcessRow> {
    let refresh_kind = ProcessRefreshKind::nothing()
        .with_memory()
        .with_cpu()
        .with_cmd(UpdateKind::OnlyIfNotSet);
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh_kind);

    let processes = system.processes();
    let selected_pids: Vec<u32> = if let Some(root) = root_pid {
        let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
        for (&pid, process) in processes {
            let pid_u32 = pid.as_u32();
            if pid_u32 == self_pid {
                continue;
            }
            let ppid = process.parent().map_or(0, |p| p.as_u32());
            children_by_parent.entry(ppid).or_default().push(pid_u32);
        }

        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        let mut collected = Vec::new();
        if processes.contains_key(&sysinfo::Pid::from_u32(root)) && root != self_pid {
            visited.insert(root);
            queue.push_back(root);
        } else if let Some(direct) = children_by_parent.get(&root) {
            for &child in direct {
                if visited.insert(child) {
                    queue.push_back(child);
                }
            }
        }
        while let Some(current) = queue.pop_front() {
            collected.push(current);
            if let Some(children) = children_by_parent.get(&current) {
                for &child in children {
                    if visited.insert(child) {
                        queue.push_back(child);
                    }
                }
            }
        }
        collected
    } else {
        processes
            .keys()
            .map(|pid| pid.as_u32())
            .filter(|&pid| pid != self_pid)
            .collect()
    };

    let mut rows = Vec::with_capacity(selected_pids.len());
    for pid_u32 in selected_pids {
        let Some(process) = processes.get(&sysinfo::Pid::from_u32(pid_u32)) else {
            continue;
        };
        let ppid = process.parent().map_or(0, |p| p.as_u32());
        let raw_cpu = f64::from(process.cpu_usage());
        let cpu_percent = if raw_cpu.is_finite() && raw_cpu >= 0.0 {
            (raw_cpu * 100.0).round() / 100.0
        } else {
            0.0
        };
        rows.push(ProcessRow {
            pid: pid_u32,
            ppid,
            pgid: read_pgid(pid_u32),
            status: format_status(process.status()),
            cpu_percent,
            rss_bytes: process.memory(),
            elapsed: format_elapsed(process.run_time()),
            command: format_command(process),
        });
    }
    rows
}

fn read_bounded_line<R: BufRead>(reader: &mut R, buf: &mut Vec<u8>) -> io::Result<Option<bool>> {
    buf.clear();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if buf.is_empty() {
                Ok(None)
            } else {
                Ok(Some(true))
            };
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len().saturating_add(pos) > MAX_REQUEST_LINE_BYTES {
                reader.consume(take);
                return Ok(Some(false));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(take);
            return Ok(Some(true));
        }
        let len = available.len();
        if buf.len().saturating_add(len) > MAX_REQUEST_LINE_BYTES {
            reader.consume(len);
            // Drain until next newline or EOF.
            loop {
                let rest = reader.fill_buf()?;
                if rest.is_empty() {
                    return Ok(Some(false));
                }
                if let Some(pos) = rest.iter().position(|&b| b == b'\n') {
                    reader.consume(pos + 1);
                    return Ok(Some(false));
                }
                let rest_len = rest.len();
                reader.consume(rest_len);
            }
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn main() -> ExitCode {
    ignore_sigpipe();

    let args: Vec<String> = env::args().skip(1).collect();
    if args.len() == 1 && args[0] == "--probe" {
        let mut stdout = io::stdout().lock();
        if stdout.write_all(PROBE_REPLY.as_bytes()).is_err() || stdout.flush().is_err() {
            return ExitCode::from(1);
        }
        return ExitCode::SUCCESS;
    }
    if !args.is_empty() {
        let _ = io::stderr().write_all(b"Usage: cafe-process-monitor [--probe]\n");
        return ExitCode::from(2);
    }

    let self_pid = std::process::id();
    let mut system = System::new();
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let mut stdout = io::stdout().lock();
    let mut line_buf = Vec::with_capacity(256);

    loop {
        match read_bounded_line(&mut reader, &mut line_buf) {
            Ok(None) => break,
            Ok(Some(false)) => {
                // Oversized request line: fail closed cleanly.
                return ExitCode::from(1);
            }
            Ok(Some(true)) => {
                if line_buf.last() == Some(&b'\r') {
                    line_buf.pop();
                }
                let Ok(text) = std::str::from_utf8(&line_buf) else {
                    return ExitCode::from(1);
                };
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(request) = serde_json::from_str::<SampleRequest>(trimmed) else {
                    return ExitCode::from(1);
                };
                let rows = collect_rows(&mut system, request.root_pid, self_pid);
                let response = SampleResponse { rows };
                if serde_json::to_writer(&mut stdout, &response).is_err()
                    || stdout.write_all(b"\n").is_err()
                    || stdout.flush().is_err()
                {
                    break;
                }
            }
            Err(_) => return ExitCode::from(1),
        }
    }

    ExitCode::SUCCESS
}
