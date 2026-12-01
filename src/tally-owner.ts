import { execFile } from "child_process";

/**
 * Finds WHOSE Tally the agent is actually reading.
 *
 * On a shared RDP server every login runs its own Tally, but only one of them
 * can listen on the TALLY_URL port (usually 9000). The agent syncs whatever
 * companies are loaded in THAT Tally, so the CRM needs to know which Windows
 * login / RDP session owns it:
 *
 *   netstat -ano            -> PID listening on the Tally port
 *   tasklist /v /fi PID     -> process name, session, Windows user
 *   qwinsta (query session) -> session id -> Windows user (fallback when
 *                              tasklist hides other users' names, i.e. the
 *                              agent is not running as an administrator)
 *
 * Windows + local TALLY_URL only. Everything is best effort: any failure
 * returns null and never affects syncing.
 */

export type TallyServerOwner = {
  port: number;
  pid: number;
  processName: string | null;
  sessionId: number | null;
  sessionName: string | null;
  osUser: string | null;
  /** PC that opened this RDP session (null for the server's own console). */
  clientName: string | null;
  detectedAt: string;
};

const COMMAND_TIMEOUT_MS = 10000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      // qwinsta exits 1 when some sessions can't be read but still prints the list.
      (_error, stdout) => resolve(String(stdout || "")),
    );
  });
}

/** Port of TALLY_URL when it points at this machine, else null. */
export function localTallyPort(): number | null {
  const raw = process.env.TALLY_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!LOCAL_HOSTS.has(url.hostname.toLowerCase())) return null;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function findListeningPid(port: number): Promise<number | null> {
  const out = await run("netstat", ["-ano", "-p", "TCP"]);
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // TCP  0.0.0.0:9000  0.0.0.0:0  LISTENING  1234   (state text is localised,
    // so match on the "any" foreign address instead of the word LISTENING)
    if (parts.length < 5 || parts[0].toUpperCase() !== "TCP") continue;
    const local = parts[1];
    const foreign = parts[2];
    if (!local.endsWith(`:${port}`) || !foreign.endsWith(":0")) continue;
    const pid = Number(parts[parts.length - 1]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

function parseCsvLine(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('"')) return [];
  return trimmed.replace(/^"|"$/g, "").split('","');
}

function cleanUser(value: string | null | undefined): string | null {
  const v = String(value || "").trim();
  if (!v || v.toUpperCase() === "N/A") return null;
  // "BIS-VM\manager1" -> "manager1"
  return v.includes("\\") ? v.split("\\").pop() || null : v;
}

async function describeProcess(pid: number) {
  const out = await run("tasklist", ["/v", "/fo", "csv", "/nh", "/fi", `PID eq ${pid}`]);
  const row = out
    .split(/\r?\n/)
    .map(parseCsvLine)
    .find((cols) => cols.length >= 4 && Number(cols[1]) === pid);
  if (!row) return null;
  const sessionId = Number(row[3]);
  return {
    processName: row[0] || null,
    sessionName: row[2] || null,
    sessionId: Number.isInteger(sessionId) ? sessionId : null,
    osUser: cleanUser(row[6]),
  };
}

async function sessionUsers(): Promise<Map<number, { user: string; name: string | null }>> {
  const map = new Map<number, { user: string; name: string | null }>();
  const out = await run("qwinsta", []);
  const lines = out.split(/\r?\n/);
  const header = lines.find((l) => /USERNAME/i.test(l) && /\bID\b/i.test(l));
  if (!header) return map;
  const userStart = header.search(/USERNAME/i);

  for (const line of lines) {
    if (line === header || !line.trim()) continue;
    const sessionName = line.slice(1, userStart).trim() || null;
    const parts = line.slice(userStart).trim().split(/\s+/);
    let user = "";
    let id = NaN;
    if (/^\d+$/.test(parts[0] || "")) {
      id = Number(parts[0]);
    } else {
      user = parts[0] || "";
      id = Number(parts[1]);
    }
    if (Number.isInteger(id) && user) map.set(id, { user, name: sessionName });
  }
  return map;
}

/**
 * Name of the PC that opened an RDP session (WTSClientName), via the Windows
 * Terminal Services API. Works without admin rights for most setups; returns
 * null for the server's own console session or when Windows refuses.
 */
const WTS_CLIENT_NAME_SCRIPT = (sessionId: number) => `
$sig = @'
[DllImport("wtsapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
public static extern bool WTSQuerySessionInformationW(IntPtr h, int s, int c, out IntPtr buf, out int bytes);
[DllImport("wtsapi32.dll")]
public static extern void WTSFreeMemory(IntPtr p);
'@
$t = Add-Type -MemberDefinition $sig -Name W -Namespace FlexTallyWts -PassThru
$p = [IntPtr]::Zero; $n = 0
if ($t::WTSQuerySessionInformationW([IntPtr]::Zero, ${sessionId}, 10, [ref]$p, [ref]$n)) {
  [Runtime.InteropServices.Marshal]::PtrToStringUni($p)
  $t::WTSFreeMemory($p)
}
`;

// Lookup costs ~1-2 s (PowerShell start), so cache per session + process.
// Expires so a user reconnecting the same session from another PC is picked up.
const CLIENT_NAME_CACHE_MS = 10 * 60 * 1000;
const clientNameCache = new Map<string, { name: string | null; at: number }>();

async function sessionClientName(sessionId: number, pid: number): Promise<string | null> {
  const key = `${sessionId}|${pid}`;
  const cached = clientNameCache.get(key);
  if (cached && Date.now() - cached.at < CLIENT_NAME_CACHE_MS) return cached.name;

  const encoded = Buffer.from(WTS_CLIENT_NAME_SCRIPT(sessionId), "utf16le").toString("base64");
  const out = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    encoded,
  ]);
  const name = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null;

  if (clientNameCache.size > 50) clientNameCache.clear();
  clientNameCache.set(key, { name, at: Date.now() });
  return name;
}

/** Who owns the Tally listening on TALLY_URL right now (null if unknown). */
export async function detectTallyServerOwner(): Promise<TallyServerOwner | null> {
  if (process.platform !== "win32") return null;
  const port = localTallyPort();
  if (!port) return null;

  try {
    const pid = await findListeningPid(port);
    if (!pid) return null;

    const proc = await describeProcess(pid);
    let osUser = proc?.osUser || null;
    let sessionName = proc?.sessionName || null;

    if (!osUser && proc?.sessionId != null) {
      const session = (await sessionUsers()).get(proc.sessionId);
      osUser = session?.user || null;
      sessionName = sessionName || session?.name || null;
    }

    // Session 0 = Windows services, which have no client PC.
    const clientName =
      proc?.sessionId != null && proc.sessionId > 0
        ? await sessionClientName(proc.sessionId, pid)
        : null;

    return {
      port,
      pid,
      processName: proc?.processName || null,
      sessionId: proc?.sessionId ?? null,
      sessionName,
      osUser,
      clientName,
      detectedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
