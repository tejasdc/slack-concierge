import { existsSync, statSync } from 'node:fs';

// This host-owned address remains known after the ledger mount and state links are hidden.
export const LEDGER_IMAGE_PATH = '/var/lib/concierge-ledger.img';
const INACCESSIBLE_DEVICE = '/run/systemd/inaccessible/chr';
// KVM is optional on runner hosts. Keep the emulator device explicit and narrow:
// --dev-bind permits device access, while the surrounding --dev stays minimal.
export const OPTIONAL_KVM_DEVICE_BIND = ['--dev-bind-try', '/dev/kvm', '/dev/kvm'] as const;

export function inaccessibleDevice(path: string): boolean {
  try { const stat = statSync(path); return stat.isCharacterDevice() && stat.rdev === 0; }
  catch { return false; }
}

/** Deny even opening the backing image, without moving the owner or backup processes.
 * A null-device bind still opens successfully; systemd's inaccessible 0:0 device does not,
 * including for mount-capable private checks that retain DAC override. */
export function agentLedgerImageCommand(command: string[], paths = [LEDGER_IMAGE_PATH]): string[] {
  if (process.platform !== 'linux') return command;
  const targets = paths.filter(path => existsSync(path) && !inaccessibleDevice(path));
  if (!targets.length) return command;
  if (!existsSync('/usr/bin/bwrap') || !existsSync(PYTHON) || !inaccessibleDevice(INACCESSIBLE_DEVICE))
    throw new Error('Agent ledger image isolation requires bubblewrap, python3 and systemd inaccessible devices.');
  // The mask is mounted from the host's own user namespace; the agent then enters a child
  // user namespace, which locks that inherited mount against unmount. bubblewrap can only
  // map one id, and a root-only map made every chown to another owner fail (npm and
  // prebuild-install extracting packages), so the child maps every id instead.
  return ['/usr/bin/bwrap', '--die-with-parent', '--bind', '/', '/', '--dev', '/dev',
    ...OPTIONAL_KVM_DEVICE_BIND,
    ...targets.flatMap(path => ['--ro-bind', INACCESSIBLE_DEVICE, path]), '--',
    PYTHON, '-I', '-c', FULL_ID_USER_NAMESPACE, ...command];
}

const PYTHON = '/usr/bin/python3';
// Enters a new user and mount namespace mapping all ids to themselves, then execs the command
// in the same process so signals and bubblewrap's parent-death signal still reach it. A forked
// helper writes the maps because a process cannot map ids beyond its own after unsharing.
// Python ignores SIGPIPE and SIGXFSZ at startup and ignored signals survive exec, so both are
// restored to their defaults to give the command the dispositions its launcher passed in.
const FULL_ID_USER_NAMESPACE = `import os, signal, sys
r, w = os.pipe(); parent = os.getpid()
if os.fork() == 0:
    os.close(w); os.read(r, 1)
    for name in ("uid_map", "gid_map"):
        with open(f"/proc/{parent}/{name}", "w") as f: f.write("0 0 4294967295\\n")
    os._exit(0)
os.close(r)
os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNS)
os.close(w)
if os.wait()[1]: sys.exit("agent user namespace could not map ids")
signal.signal(signal.SIGPIPE, signal.SIG_DFL); signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
os.execvp(sys.argv[1], sys.argv[1:])`;

export function codexDaemonImageCommand(command: string, args: string[]): string[] {
  return args[0] === 'app-server' && args[1] === 'daemon' && ['start', 'restart'].includes(args[2] ?? '')
    ? agentLedgerImageCommand([command, ...args]) : [command, ...args];
}
