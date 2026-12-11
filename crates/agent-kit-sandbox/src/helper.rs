//! GRIDA-SEC-004 — the trusted in-sandbox launcher. The owner's end of the
//! private status channel is also its control channel: end of stream or any
//! unknown byte ends everything this helper launched.

use crate::wire::{self, Launch, Mode, Task};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, IntoRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
#[cfg(target_os = "linux")]
use std::os::unix::process::CommandExt;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

/// How long a terminal relay may keep forwarding output once the payload's
/// group has ended. A descendant in another group can hold the terminal open.
const RELAY_DRAIN: Duration = Duration::from_millis(500);
/// The window size a session terminal starts with.
const TERMINAL_COLUMNS: u16 = 80;
const TERMINAL_ROWS: u16 = 24;
/// How long the helper keeps ending what remains of the payload's session.
const SESSION_SWEEP: Duration = Duration::from_secs(2);
const SESSION_SWEEP_PAUSE: Duration = Duration::from_millis(5);

/// What the owner asked of the helper.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Control {
    Interrupt,
    Stop,
    OwnerGone,
}

/// Read one control request. A failed read, end of stream or an unknown byte
/// fails closed as [`Control::OwnerGone`].
fn read_control(reader: &mut impl std::io::Read) -> Control {
    let mut byte = [0];
    loop {
        return match reader.read(&mut byte) {
            Ok(1) => match byte[0] {
                wire::CONTROL_INTERRUPT => Control::Interrupt,
                wire::CONTROL_STOP => Control::Stop,
                _ => Control::OwnerGone,
            },
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            _ => Control::OwnerGone,
        };
    }
}

pub fn run() -> bool {
    let mut arguments = std::env::args_os().skip(1);
    let (Some(flag), Some(raw_fd)) = (arguments.next(), arguments.next()) else {
        return false;
    };
    let Ok(status_fd) = raw_fd.to_string_lossy().parse::<i32>() else {
        return false;
    };
    let broker = arguments.next();
    if flag != wire::HELPER_FLAG || status_fd < 3 || arguments.next().is_some() {
        return false;
    }
    let Ok(mut status) = inherited_file(status_fd) else {
        return false;
    };
    let fx_broker = match broker
        .map(|arg| prepare_fx_broker(&arg, &mut status))
        .transpose()
    {
        Ok(broker) => broker,
        Err(error) => return setup_failed(&mut status, "FX broker", &error),
    };
    let launch = read_launch().and_then(validate);
    let Ok(launch) = launch else {
        let _ = status.write_all(&[wire::STATUS_SETUP_FAILED]);
        return false;
    };
    match launch.task {
        Task::Probe => {
            if probe(&launch.private_temp, launch.enforcement).is_err() {
                let _ = status.write_all(&[wire::STATUS_SETUP_FAILED]);
                return false;
            }
            if !report_exit(&mut status, wire::STATUS_EXIT, 0) {
                return false;
            }
            hold_until_released(&mut status);
            true
        }
        Task::Command {
            executable,
            arguments,
            cwd,
            mut environment,
            mode,
        } => {
            if fx_broker.is_some() {
                environment.insert("GRIDA_FX_HOST".into(), "broker:3".into());
            }
            supervise(
                status,
                Spec {
                    executable,
                    arguments,
                    cwd,
                    environment,
                    mode,
                    unconfined: launch.enforcement == wire::Enforcement::Unconfined,
                    fx_broker,
                },
            )
        }
    }
}

struct Spec {
    executable: PathBuf,
    arguments: Vec<String>,
    cwd: PathBuf,
    environment: BTreeMap<String, String>,
    mode: Mode,
    unconfined: bool,
    fx_broker: Option<File>,
}

/// A pseudo-terminal allocated inside the sandbox. Both ends close on exec;
/// the payload receives the secondary end only as its stdio.
struct Terminal {
    primary: File,
    secondary: File,
}

/// The helper's handles on a session terminal's primary end.
struct Primary {
    relay: File,
    interrupt: File,
    /// Given to the payload as its stdio and controlling terminal.
    secondary: Option<File>,
}

/// The launched payload, as the helper may still signal it.
struct Payload {
    pid: i32,
    /// The payload's session on macOS: its own for a terminal session, the
    /// helper's otherwise. Job control can move a process to another group
    /// of that session, which a group signal does not reach.
    session: i32,
    unconfined: bool,
    /// The payload's own process group: always for a terminal session, and
    /// for a pipe session on Linux, where the helper's group reaches outside
    /// the PID namespace.
    group: Option<i32>,
    mode: Mode,
    /// True until the helper reaps the payload. A pid or group signal is sent
    /// only while it holds, so the identifiers cannot have been reused.
    unreaped: Mutex<bool>,
    /// Terminal mode: where an interrupt is typed.
    primary: Option<File>,
}

impl Payload {
    fn interrupt(&self) {
        match self.mode {
            Mode::Finite => {}
            Mode::Terminal => {
                // The line discipline turns this into SIGINT for the
                // terminal's foreground process group, or delivers it as
                // input when the payload disabled signal characters.
                if let Some(mut primary) = self.primary.as_ref() {
                    let _ = primary.write_all(&[0x03]);
                }
            }
            Mode::Pipe => self.signal(libc::SIGINT),
        }
    }

    /// End the payload and its own group while the owner still waits for
    /// the report.
    fn end(&self) {
        self.signal(libc::SIGKILL);
    }

    #[allow(unsafe_code)]
    fn signal(&self, signal: i32) {
        let unreaped = self
            .unreaped
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !*unreaped {
            return;
        }
        let target = match (self.group, self.mode, signal) {
            (Some(group), _, _) => -group,
            // A macOS pipe payload shares the helper's group, which the
            // launcher created and holds only sandboxed processes. The helper
            // ignores the interrupt through a handler the payload does not
            // inherit across exec.
            (None, Mode::Pipe, libc::SIGINT) => 0,
            (None, _, _) => self.pid,
        };
        unsafe { libc::kill(target, signal) };
    }

    /// The owner closed the control channel or broke its protocol. Nothing
    /// remains to report to, so end everything this helper launched.
    #[allow(unsafe_code)]
    fn owner_gone(&self) -> ! {
        self.end();
        // The helper leads the launcher's process group, which holds only
        // sandboxed processes. On Linux the helper is the namespace's first
        // process, and its exit ends every other process in it.
        if cfg!(target_os = "macos") || self.unconfined {
            // Never revisit a terminal session identifier after its leader
            // was reaped: that identifier may already belong to other work.
            let unreaped = self
                .unreaped
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if *unreaped {
                end_session(self.session);
            }
            unsafe { libc::kill(0, libc::SIGKILL) };
        }
        unsafe { libc::_exit(1) }
    }

    /// After the payload exited and before it is reaped, end what remains
    /// in its own group and, on macOS, in its session. Returns whether
    /// nothing of the payload remains. On Linux the PID namespace ends with
    /// the helper.
    fn end_group(&self) -> bool {
        if self.group.is_some() {
            self.end();
        }
        if cfg!(target_os = "macos") || self.unconfined {
            end_session(self.session)
        } else {
            true
        }
    }

    fn reap(&self, child: &mut Launched) -> std::io::Result<std::process::ExitStatus> {
        *self
            .unreaped
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = false;
        child.wait()
    }
}

#[allow(unsafe_code)]
fn supervise(mut status: File, spec: Spec) -> bool {
    let session = spec.mode != Mode::Finite;
    let Ok(control) = status.try_clone() else {
        let _ = status.write_all(&[wire::STATUS_SETUP_FAILED]);
        return false;
    };
    let mut command = Command::new(&spec.executable);
    command
        .args(&spec.arguments)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(&spec.environment);
    let prepared = (|| -> std::io::Result<(Option<Primary>, Option<File>)> {
        match spec.mode {
            Mode::Finite => Ok((None, None)),
            Mode::Pipe => {
                // Stdin is the owner's pipe, closed after setup. Stdout and
                // stderr share one pipe so output keeps its arrival order.
                let merged = std::io::stdout().as_fd().try_clone_to_owned()?;
                command.stderr(Stdio::from(merged));
                #[cfg(target_os = "linux")]
                command.process_group(0);
                #[cfg(target_os = "macos")]
                ignore_interrupts()?;
                let null = OpenOptions::new().write(true).open("/dev/null")?;
                Ok((None, Some(null)))
            }
            Mode::Terminal => {
                let terminal = open_terminal()?;
                let interrupt = terminal.primary.try_clone()?;
                Ok((
                    Some(Primary {
                        relay: terminal.primary,
                        interrupt,
                        secondary: Some(terminal.secondary),
                    }),
                    None,
                ))
            }
        }
    })();
    let (mut primary, null) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => return setup_failed(&mut status, "stdio", &error),
    };
    let secondary = primary
        .as_mut()
        .and_then(|primary| primary.secondary.take());
    // This helper starts exactly one payload. Set inheritance here so the
    // standard library can use posix_spawn under the confined syscall filter.
    // Relay threads perform I/O and never launch another process.
    if spec.fx_broker.is_some() && unsafe { libc::fcntl(3, libc::F_SETFD, 0) } < 0 {
        return setup_failed(&mut status, "FX broker", &std::io::Error::last_os_error());
    }
    let launched = match &secondary {
        Some(terminal) => spawn_terminal(&spec, terminal).map(Launched::Forked),
        None => command.spawn().map(Launched::Spawned),
    };
    drop(spec.fx_broker);
    let mut child = match launched {
        Ok(child) => child,
        Err(error) => return setup_failed(&mut status, "spawn", &error),
    };
    // Only the payload's copies of the secondary end remain, so the
    // terminal's output ends once the payload's processes close theirs.
    drop(secondary);
    drop(command);
    let pid = child.id();
    let (relay, primary) = primary.map_or((None, None), |primary| {
        (Some(primary.relay), Some(primary.interrupt))
    });
    let payload = Arc::new(Payload {
        pid,
        session: match spec.mode {
            Mode::Terminal => pid,
            _ => unsafe { libc::getsid(0) },
        },
        unconfined: spec.unconfined,
        group: match spec.mode {
            Mode::Terminal => Some(pid),
            Mode::Pipe if cfg!(target_os = "linux") => Some(pid),
            _ => None,
        },
        mode: spec.mode,
        unreaped: Mutex::new(true),
        primary,
    });
    if let Some(null) = null {
        // Only the payload and its descendants keep the output pipe open, so
        // the owner sees its end once they close it.
        unsafe { libc::dup2(null.as_raw_fd(), libc::STDOUT_FILENO) };
    }
    let relay = relay.map(relay_terminal);
    if status.write_all(&[wire::STATUS_READY]).is_err() {
        payload.end();
        let _ = payload.reap(&mut child);
        return false;
    }
    let reader = {
        let payload = Arc::clone(&payload);
        std::thread::Builder::new()
            .name("control".into())
            .spawn(move || {
                let mut control = control;
                loop {
                    match read_control(&mut control) {
                        Control::Interrupt => payload.interrupt(),
                        Control::Stop => payload.end(),
                        Control::OwnerGone => payload.owner_gone(),
                    }
                }
            })
    };
    let Ok(reader) = reader else {
        payload.end();
        let _ = payload.reap(&mut child);
        return false;
    };
    if wait_exited(pid).is_err() {
        payload.end();
        let _ = payload.reap(&mut child);
        return false;
    }
    let ended = payload.end_group();
    if let Some(relay) = relay {
        let _ = relay.recv_timeout(RELAY_DRAIN);
    }
    let Ok(exit) = payload.reap(&mut child) else {
        return false;
    };
    let reported = if let Some(code) = exit.code() {
        report_exit(&mut status, wire::STATUS_EXIT, code)
    } else if let Some(signal) = exit.signal() {
        report_exit(&mut status, wire::STATUS_SIGNAL, signal)
    } else {
        false
    };
    let confirmation = if ended {
        wire::STATUS_GROUP_ENDED
    } else {
        wire::STATUS_GROUP_UNVERIFIED
    };
    if !reported || ((session || spec.unconfined) && status.write_all(&[confirmation]).is_err()) {
        return false;
    }
    // Keep a live group leader until the owner signals the group or closes
    // its end of the private status channel, which ends the helper.
    if cfg!(target_os = "macos") || spec.unconfined {
        let _ = reader.join();
    } else {
        drop(reader);
    }
    true
}

/// Observe the payload's exit without reaping it, so its pid and group stay
/// reserved while the helper may still signal them. On Linux the helper is
/// the namespace's first process and inherits orphaned descendants; those
/// are reaped as they exit so a long session does not accumulate them.
#[allow(unsafe_code)]
fn wait_exited(pid: i32) -> std::io::Result<()> {
    loop {
        let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
        let result =
            unsafe { libc::waitid(libc::P_ALL, 0, &mut info, libc::WEXITED | libc::WNOWAIT) };
        if result != 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        let exited = unsafe { info.si_pid() };
        if exited == pid {
            return Ok(());
        }
        if exited > 0 {
            unsafe { libc::waitpid(exited, std::ptr::null_mut(), 0) };
        }
    }
}

/// End every process of `session` but the helper, until none remains or the
/// sweep's time runs out. Returns whether none remains. A process table this
/// helper cannot read leaves the session unconfirmed.
#[allow(unsafe_code)]
fn end_session(session: i32) -> bool {
    let deadline = std::time::Instant::now() + SESSION_SWEEP;
    loop {
        let Some(members) = session_members(session) else {
            return false;
        };
        if members.is_empty() {
            return true;
        }
        for member in members {
            // Checked again just before the signal: the member may have
            // exited since the listing.
            if unsafe { libc::getsid(member) } == session {
                unsafe { libc::kill(member, libc::SIGKILL) };
            }
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(SESSION_SWEEP_PAUSE);
    }
}

/// The live processes of `session` other than the helper. Exited processes
/// awaiting their parent are not counted. `None` when the process table or a
/// process's state cannot be read.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn session_members(session: i32) -> Option<Vec<i32>> {
    let own = unsafe { libc::getpid() };
    let mut capacity = 1024;
    let pids = loop {
        let mut pids = vec![0 as libc::pid_t; capacity];
        let bytes = i32::try_from(capacity * std::mem::size_of::<libc::pid_t>()).ok()?;
        let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        let count = usize::try_from(count).ok()?;
        if count < capacity {
            pids.truncate(count);
            break pids;
        }
        capacity = capacity
            .checked_mul(2)
            .filter(|capacity| *capacity <= 1 << 20)?;
    };
    let mut members = Vec::new();
    for pid in pids {
        if pid <= 0 || pid == own {
            continue;
        }
        let sid = unsafe { libc::getsid(pid) };
        if sid < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                continue;
            }
            return None;
        }
        if sid != session {
            continue;
        }
        let mut info = unsafe { std::mem::zeroed::<libc::proc_bsdinfo>() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let read = unsafe {
            libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
        };
        if read == size && info.pbi_status == libc::SZOMB {
            continue;
        }
        if read != size && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            continue;
        }
        members.push(pid);
    }
    Some(members)
}

/// Linux unconfined launches share the host process table. Select only the
/// payload's reserved session; never imply that a new session is contained.
#[cfg(target_os = "linux")]
#[allow(unsafe_code)]
fn session_members(session: i32) -> Option<Vec<i32>> {
    let own = unsafe { libc::getpid() };
    let mut members = Vec::new();
    for (count, entry) in std::fs::read_dir("/proc").ok()?.enumerate() {
        if count > 1 << 20 {
            return None;
        }
        let entry = entry.ok()?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<i32>().ok())
        else {
            continue;
        };
        if pid <= 0 || pid == own || unsafe { libc::getsid(pid) } != session {
            continue;
        }
        match std::fs::read_to_string(entry.path().join("stat")) {
            Ok(stat) => {
                let state = stat.rsplit_once(')')?.1.split_whitespace().next()?;
                if state != "Z" && state != "X" {
                    members.push(pid);
                }
            }
            // Procfs may lose the task after the stat file was opened.
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    || error.raw_os_error() == Some(libc::ESRCH) => {}
            Err(_) => return None,
        }
    }
    Some(members)
}

#[cfg(target_os = "macos")]
extern "C" fn interrupt_ignored(_: libc::c_int) {}

/// A pipe payload on macOS shares the helper's group, so an interrupt sent
/// to that group must not end the helper. A caught signal resets to its
/// default at exec, while an ignored one would be inherited.
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn ignore_interrupts() -> std::io::Result<()> {
    let handler: extern "C" fn(libc::c_int) = interrupt_ignored;
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = handler as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        if libc::sigaction(libc::SIGINT, &action, std::ptr::null_mut()) != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

/// A payload the helper started and must reap.
enum Launched {
    Spawned(Child),
    /// A terminal payload, forked by the helper itself. On Linux the standard
    /// library reports exec failures over a socket pair, which the syscall
    /// filter denies, so it cannot start a payload that needs setup between
    /// fork and exec.
    Forked(i32),
}

impl Launched {
    fn id(&self) -> i32 {
        match self {
            Self::Spawned(child) => child.id() as i32,
            Self::Forked(pid) => *pid,
        }
    }

    #[allow(unsafe_code)]
    fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let pid = match self {
            Self::Spawned(child) => return child.wait(),
            Self::Forked(pid) => *pid,
        };
        loop {
            let mut status = 0;
            if unsafe { libc::waitpid(pid, &mut status, 0) } == pid {
                return Ok(std::process::ExitStatus::from_raw(status));
            }
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}

/// Start a terminal payload as a new session whose stdio and controlling
/// terminal are `terminal`. The child reports a failed step and its errno
/// over a close-on-exec pipe; an empty pipe means exec succeeded.
#[allow(unsafe_code)]
fn spawn_terminal(spec: &Spec, terminal: &File) -> std::io::Result<i32> {
    use std::ffi::CString;
    const STEPS: [&str; 5] = ["setsid", "stdio", "TIOCSCTTY", "chdir", "execve"];
    let c_string = |bytes: &[u8]| {
        CString::new(bytes).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))
    };
    let program = c_string(spec.executable.as_os_str().as_bytes())?;
    let cwd = c_string(spec.cwd.as_os_str().as_bytes())?;
    let mut arguments = vec![program.clone()];
    for argument in &spec.arguments {
        arguments.push(c_string(argument.as_bytes())?);
    }
    let mut environment = Vec::with_capacity(spec.environment.len());
    for (name, value) in &spec.environment {
        environment.push(c_string(format!("{name}={value}").as_bytes())?);
    }
    let pointers = |strings: &[CString]| {
        strings
            .iter()
            .map(|string| string.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect::<Vec<_>>()
    };
    let argv = pointers(&arguments);
    let envp = pointers(&environment);
    let mut report = [0; 2];
    if unsafe { libc::pipe(report.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let [read_end, write_end] = report;
    let reader = unsafe { File::from_raw_fd(read_end) };
    let writer = unsafe { File::from_raw_fd(write_end) };
    for fd in report {
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    let secondary = terminal.as_raw_fd();
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if pid == 0 {
        // Between fork and exec only async-signal-safe calls run.
        unsafe {
            let fail = |step: u8| -> ! {
                let errno = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EINVAL)
                    .to_be_bytes();
                let frame = [step, errno[0], errno[1], errno[2], errno[3]];
                libc::write(write_end, frame.as_ptr().cast(), frame.len());
                libc::_exit(127)
            };
            // Start from the default signal state, as a spawned process does;
            // the helper's runtime ignores SIGPIPE, which exec would keep.
            let mut empty = std::mem::zeroed::<libc::sigset_t>();
            libc::sigemptyset(&mut empty);
            libc::pthread_sigmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            if libc::setsid() < 0 {
                fail(0);
            }
            for target in 0..3 {
                if libc::dup2(secondary, target) < 0 {
                    fail(1);
                }
            }
            if libc::ioctl(0, libc::TIOCSCTTY as _, 0 as libc::c_int) < 0 {
                fail(2);
            }
            if libc::chdir(cwd.as_ptr()) < 0 {
                fail(3);
            }
            libc::execve(program.as_ptr(), argv.as_ptr(), envp.as_ptr());
            fail(4)
        }
    }
    drop(writer);
    let mut frame = Vec::new();
    let read = (&reader).take(5).read_to_end(&mut frame);
    if matches!(read, Ok(0)) {
        return Ok(pid);
    }
    let mut failed = Launched::Forked(pid);
    let _ = failed.wait();
    Err(match frame.as_slice() {
        [step, a, b, c, d] => {
            let error = std::io::Error::from_raw_os_error(i32::from_be_bytes([*a, *b, *c, *d]));
            let step = STEPS.get(usize::from(*step)).copied().unwrap_or("unknown");
            std::io::Error::new(error.kind(), format!("{step}: {error}"))
        }
        _ => std::io::Error::other("terminal payload start was not confirmed"),
    })
}

#[allow(unsafe_code)]
fn open_terminal() -> std::io::Result<Terminal> {
    let failed = |call: &str| {
        let error = std::io::Error::last_os_error();
        std::io::Error::new(error.kind(), format!("{call}: {error}"))
    };
    let check = |call: &str, result: libc::c_int| {
        if result < 0 {
            Err(failed(call))
        } else {
            Ok(result)
        }
    };
    let fd = check("posix_openpt", unsafe {
        libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY)
    })?;
    let primary = unsafe { File::from_raw_fd(fd) };
    check("fcntl", unsafe {
        libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC)
    })?;
    check("grantpt", unsafe { libc::grantpt(fd) })?;
    check("unlockpt", unsafe { libc::unlockpt(fd) })?;
    // The helper is single threaded here, so the shared name buffer is safe.
    let name = unsafe { libc::ptsname(fd) };
    if name.is_null() {
        return Err(failed("ptsname"));
    }
    let name = unsafe { std::ffi::CStr::from_ptr(name) };
    let path = PathBuf::from(std::ffi::OsStr::from_bytes(name.to_bytes()));
    let secondary = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY)
        .open(&path)
        .map_err(|error| {
            std::io::Error::new(error.kind(), format!("open {}: {error}", path.display()))
        })?;
    let size = libc::winsize {
        ws_row: TERMINAL_ROWS,
        ws_col: TERMINAL_COLUMNS,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    check("TIOCSWINSZ", unsafe {
        libc::ioctl(fd, libc::TIOCSWINSZ as _, &size)
    })?;
    Ok(Terminal { primary, secondary })
}

/// Relay owner input to the terminal and terminal output to the owner. The
/// returned channel reports when output ended, which happens once every
/// holder of the secondary end has closed it.
fn relay_terminal(primary: File) -> mpsc::Receiver<()> {
    let (ended, receiver) = mpsc::channel();
    let output = (
        primary.try_clone(),
        std::io::stdout().as_fd().try_clone_to_owned(),
    );
    if let (Ok(mut source), Ok(target)) = output {
        let mut target = File::from(target);
        let _ = std::thread::Builder::new()
            .name("terminal-output".into())
            .spawn(move || {
                let mut bytes = [0; 16 * 1024];
                loop {
                    match source.read(&mut bytes) {
                        Ok(0) => break,
                        Ok(count) => {
                            if target.write_all(&bytes[..count]).is_err() {
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                        // Linux reports EIO once the secondary end is closed.
                        Err(_) => break,
                    }
                }
                let _ = ended.send(());
            });
    }
    if let Ok(source) = std::io::stdin().as_fd().try_clone_to_owned() {
        let mut source = File::from(source);
        let mut target = primary;
        let _ = std::thread::Builder::new()
            .name("terminal-input".into())
            .spawn(move || {
                let mut bytes = [0; 16 * 1024];
                loop {
                    match source.read(&mut bytes) {
                        Ok(0) => break,
                        Ok(count) => {
                            if target.write_all(&bytes[..count]).is_err() {
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            });
    }
    receiver
}

/// Report a payload that never started. The reason goes to the launcher's
/// stderr, which the owner captures as diagnostics; it names only the setup
/// step and the system error, never payload input.
fn setup_failed(status: &mut File, step: &str, error: &std::io::Error) -> bool {
    eprintln!("agent-kit-sandbox: payload setup failed at {step}: {error}");
    let _ = status.write_all(&[wire::STATUS_SETUP_FAILED]);
    false
}

fn report_exit(status: &mut File, kind: u8, value: i32) -> bool {
    let mut frame = [0; 5];
    frame[0] = kind;
    frame[1..].copy_from_slice(&value.to_be_bytes());
    status.write_all(&frame).is_ok()
}

/// After a probe, keep a live group leader on macOS until the owner signals
/// the group or closes its end of the private status channel.
fn hold_until_released(status: &mut File) {
    #[cfg(target_os = "macos")]
    let _ = read_control(status);
    #[cfg(target_os = "linux")]
    let _ = status;
}

#[allow(unsafe_code)]
fn inherited_file(fd: i32) -> std::io::Result<File> {
    // The launcher preserves only the explicitly supplied descriptors.
    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

// Claim descriptor 3 before opening the helper's other files and control
// pipes. Keep it close-on-exec everywhere except the actual payload.
fn prepare_fx_broker(arg: &std::ffi::OsStr, status: &mut File) -> std::io::Result<File> {
    let fd = arg
        .to_str()
        .and_then(|s| s.parse::<i32>().ok())
        .filter(|&fd| fd >= 3 && fd != status.as_raw_fd())
        .ok_or(std::io::ErrorKind::InvalidInput)?;
    let broker = inherited_file(fd)?;
    if fd == 3 {
        return Ok(broker);
    }
    if status.as_raw_fd() == 3 {
        *status = status.try_clone()?;
    }
    let reserved = broker.try_clone()?;
    if reserved.as_raw_fd() != 3 {
        return Err(std::io::Error::other("payload descriptor 3 is occupied"));
    }
    Ok(reserved)
}

#[allow(unsafe_code)]
fn read_launch() -> std::io::Result<Launch> {
    // Read the exact setup frame without reading ahead into payload stdin.
    let mut input = unsafe { File::from_raw_fd(libc::STDIN_FILENO) };
    let result = (|| {
        let mut length = [0; 4];
        input.read_exact(&mut length)?;
        let length = u32::from_be_bytes(length) as usize;
        if length > wire::MAX_FRAME_BYTES {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        let mut bytes = vec![0; length];
        input.read_exact(&mut bytes)?;
        serde_json::from_slice(&bytes).map_err(std::io::Error::other)
    })();
    let _ = input.into_raw_fd();
    result
}

fn validate(launch: Launch) -> std::io::Result<Launch> {
    if !launch.roots.iter().all(wire::PathIdentity::matches) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    if launch.enforcement == wire::Enforcement::Unconfined {
        #[cfg(target_os = "linux")]
        if launch.broker_password.is_some() || launch.http_proxy_password.is_some() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        #[allow(unsafe_code)]
        let ordinary = unsafe {
            libc::geteuid() != 0
                && libc::geteuid() == libc::getuid()
                && libc::getegid() == libc::getgid()
        };
        if !ordinary {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        #[cfg(target_os = "linux")]
        #[allow(unsafe_code)]
        unsafe {
            // Refuse privilege gains through setuid or file capabilities, and
            // do not expose the supervisor to ordinary ptrace/proc inspection.
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                || libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) != 0
            {
                return Err(std::io::Error::last_os_error());
            }
        }
        return Ok(launch);
    }
    #[cfg(target_os = "linux")]
    {
        let current = wire::namespaces()?;
        if current
            .iter()
            .zip(launch.host_namespaces)
            .any(|(inside, outside)| *inside == outside)
            || std::process::id() != 1
        {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        confine_linux(launch)
    }
    #[cfg(not(target_os = "linux"))]
    Ok(launch)
}

#[cfg(target_os = "linux")]
fn confine_linux(mut launch: Launch) -> std::io::Result<Launch> {
    use std::io;
    use std::net::{Shutdown, TcpListener};
    use std::os::unix::net::UnixStream;

    if let Some(password) = launch.http_proxy_password.take() {
        use std::os::unix::fs::FileTypeExt;

        let Task::Command { environment, .. } = &mut launch.task else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        let broker = launch.private_temp.join("broker.sock");
        if launch.broker_password.is_some()
            || !std::fs::symlink_metadata(&broker)?.file_type().is_socket()
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        crate::proxy_environment::configure(environment, listener.local_addr()?.port(), &password);
        // The worker stays in the private namespaces and opens only the
        // mounted broker socket. The separate filtered launch thread starts
        // the payload with no broker descriptors.
        relay_http_proxy(listener, File::open(&launch.private_temp)?)?;
        crate::linux_seccomp::apply(true)?;
        return Ok(launch);
    }

    let relay = if let Some(password) = launch.broker_password.take() {
        let Task::Command {
            environment,
            mode: Mode::Finite,
            ..
        } = &mut launch.task
        else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        let broker = UnixStream::connect(launch.private_temp.join("broker.sock"))?;
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
        let proxy = format!("socks5h://grida:{password}@{}", listener.local_addr()?);
        environment.retain(|key, _| !key.to_ascii_lowercase().ends_with("_proxy"));
        for key in [
            "all_proxy",
            "ALL_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
        ] {
            environment.insert(key.into(), proxy.clone());
        }
        Some((listener, broker))
    } else {
        None
    };
    // Install before creating any child or relay thread. No payload can
    // use the mounted Unix socket. The one preconnected fd is CLOEXEC.
    crate::linux_seccomp::apply(relay.is_some())?;
    if let Some((listener, broker)) = relay {
        std::thread::Builder::new()
            .name("broker".into())
            .spawn(move || -> io::Result<()> {
                let (stream, _) = listener.accept()?;
                let mut request = stream.try_clone()?;
                let mut uplink = broker.try_clone()?;
                std::thread::Builder::new()
                    .name("broker-send".into())
                    .spawn(move || -> io::Result<()> {
                        io::copy(&mut request, &mut uplink)?;
                        uplink.shutdown(Shutdown::Write)
                    })?;
                let mut response = broker;
                let mut downlink = stream;
                io::copy(&mut response, &mut downlink)?;
                downlink.shutdown(Shutdown::Write)
            })?;
    }
    Ok(launch)
}

#[cfg(target_os = "linux")]
fn relay_http_proxy(listener: std::net::TcpListener, broker_dir: File) -> std::io::Result<()> {
    use tokio::net::{TcpListener, UnixStream};
    use tokio::task::JoinSet;

    const MAX_CONNECTIONS: usize = 32;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()?;
    let listener = {
        let _runtime = runtime.enter();
        TcpListener::from_std(listener)?
    };
    std::thread::Builder::new()
        .name("http-proxy".into())
        .spawn(move || {
            runtime.block_on(async move {
                // The caller's temporary path may exceed sockaddr_un's limit.
                // Use the pinned directory's short procfs alias inside the namespace.
                let broker = PathBuf::from(format!("/proc/self/fd/{}/broker.sock", broker_dir.as_raw_fd()));
                let mut connections = JoinSet::new();
                loop {
                    tokio::select! {
                        accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                            let Ok((mut client, _)) = accepted else { return; };
                            let broker = broker.clone();
                            connections.spawn(async move {
                                if let Ok(mut peer) = UnixStream::connect(broker).await {
                                    let _ = tokio::io::copy_bidirectional(&mut client, &mut peer).await;
                                }
                            });
                        }
                        _ = connections.join_next(), if !connections.is_empty() => {}
                    }
                }
            });
        })?;
    Ok(())
}

fn probe(temp: &std::path::Path, enforcement: wire::Enforcement) -> std::io::Result<()> {
    use std::os::unix::net::UnixListener;
    // Both filesystem and abstract Unix socket authority must be unavailable
    // to payloads. Binding inside a private writable directory distinguishes
    // an IPC denial from a filesystem permission error.
    if enforcement == wire::Enforcement::Confined
        && UnixListener::bind(temp.join("socket-probe")).is_ok()
    {
        return Err(std::io::Error::other("unexpected Unix bind access"));
    }
    let address = std::net::SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, 0);
    if enforcement == wire::Enforcement::Confined && std::net::TcpListener::bind(address).is_ok() {
        return Err(std::io::Error::other("unexpected IP bind access"));
    }
    let mut file = tempfile::tempfile_in(temp)?;
    file.write_all(b"probe")?;
    if file.as_raw_fd() <= 2 {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_probe_helper_releases_its_wait_when_the_owner_disappears() {
        let (mut owner, helper) = UnixStream::pair().unwrap();
        let timeout = Duration::from_secs(1);
        owner.set_read_timeout(Some(timeout)).unwrap();
        let (finished, completion) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut status = File::from(OwnedFd::from(helper));
            let reported = report_exit(&mut status, wire::STATUS_EXIT, 0);
            hold_until_released(&mut status);
            finished.send(reported).unwrap();
        });
        let mut frame = [0; 5];
        owner.read_exact(&mut frame).unwrap();
        assert_eq!(frame, [wire::STATUS_EXIT, 0, 0, 0, 0]);
        assert!(matches!(
            completion.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
        drop(owner);
        assert!(completion.recv_timeout(timeout).unwrap());
        worker.join().unwrap();
    }
}

#[cfg(test)]
mod control_tests {
    use super::*;

    #[test]
    fn control_requests_fail_closed() {
        let read = |bytes: &[u8]| read_control(&mut std::io::Cursor::new(bytes.to_vec()));
        assert_eq!(read(b"I"), Control::Interrupt);
        assert_eq!(read(b"T"), Control::Stop);
        assert_eq!(read(b""), Control::OwnerGone);
        assert_eq!(read(b"X"), Control::OwnerGone);
        assert_eq!(read(b"\0"), Control::OwnerGone);
        let mut stream = std::io::Cursor::new(b"IIT".to_vec());
        assert_eq!(read_control(&mut stream), Control::Interrupt);
        assert_eq!(read_control(&mut stream), Control::Interrupt);
        assert_eq!(read_control(&mut stream), Control::Stop);
        assert_eq!(read_control(&mut stream), Control::OwnerGone);
    }
}
